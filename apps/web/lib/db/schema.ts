import { sql } from "drizzle-orm";
import type { SandboxDispatchEvidence } from "@/lib/sandbox/dispatch-evidence";
import type { AutomaticReviewRequest } from "@/lib/review/automatic-request";
import type { PluginManifest } from "@entry-agents/agent";
import type { SandboxState } from "@entry-agents/sandbox";
import type { EmailPreferences } from "@/lib/email/preferences";
import type { GlobalSkillRef } from "@/lib/skills/global-skill-refs";
import {
  boolean,
  bigint,
  bigserial,
  check,
  foreignKey,
  index,
  integer,
  numeric,
  jsonb,
  pgTable,
  primaryKey,
  real,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

// users
export const users = pgTable("users", {
  id: text("id").primaryKey(),
  username: text("username").notNull(),
  email: text("email"),
  emailVerified: boolean("email_verified").notNull().default(false),
  name: text("name"),
  avatarUrl: text("avatar_url"),
  isAdmin: boolean("is_admin").notNull().default(false),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
  lastLoginAt: timestamp("last_login_at").defaultNow().notNull(),
  // --- Billing (Bachs-backed credit plans) ---
  // "free" | "plus" | "entry" | "pro" | "max" -- see lib/billing/plans.ts for the
  // catalog (price, credit grant, model access) each id maps to.
  plan: text("plan", {
    enum: [
      "free",
      "sprint_weekly",
      "sprint_monthly",
      "builder_weekly",
      "builder_monthly",
      "scale_weekly",
      "scale_monthly",
      "plus",
      "entry",
      "pro",
      "max",
      "x",
    ],
  })
    .notNull()
    .default("free"),
  // Spendable balance, in USD cents, against the live model cost catalog.
  // Free-plan users get a small one-time trial grant here; paid plans get
  // their creditGrantCents re-topped-up on each successful renewal.
  creditBalanceCents: integer("credit_balance_cents").notNull().default(50),
  // Subscription-grant pool (2026-09-15, owner: "when monthly
  // subscription expires, user credit expires along with it"). Tracks
  // how much of the balance is unspent plan-grant credit. Usage debits
  // consume the pool FIRST, so this is always exactly the unspent
  // grant. When a subscription ends (expiry sweeper or disable
  // webhook) this amount is removed from the balance -- paid top-ups
  // survive. Pre-existing balances are grandfathered (pool starts at
  // 0; only grants after this column ships enter it).
  planGrantBalanceCents: integer("plan_grant_balance_cents")
    .notNull()
    .default(0),
  // When the current paid billing cycle renews/re-grants credit. Null for
  // free-plan users (no recurring cycle).
  billingCycleAnchor: timestamp("billing_cycle_anchor"),
  // Immutable billing anchor used for UTC month-end clamping (Jan 31 -> Feb 28/29 -> Mar 31)
  billingAnchorAt: timestamp("billing_anchor_at"),
  // Authoritative Bachs UTC cycle boundaries (or anchored fallback)
  currentPeriodStart: timestamp("current_period_start"),
  currentPeriodEnd: timestamp("current_period_end"),
  subscriptionStatus: text("subscription_status"),
  cancelAtPeriodEnd: boolean("cancel_at_period_end").notNull().default(false),
  // Anti-waste default: step pinned 2x8/4x16 Scale projects down to 1x4 before paid overflow
  autoStepDownOnOverflow: boolean("auto_step_down_on_overflow")
    .notNull()
    .default(true),
  // Bachs customer record (cust_...). Renamed from paystack_customer_code
  // when the provider was swapped; same meaning, provider-neutral name.
  billingCustomerCode: text("billing_customer_code"),
  billingSubscriptionCode: text("billing_subscription_code"),
  // Per-user turn lock (billing correctness): holds the workflowRunId of
  // whichever chat turn is currently allowed to spend this user's
  // balance. Prevents two concurrent turns (e.g. two open tabs/chats)
  // from each reading the same starting balance and both being allowed
  // to spend against it before either notices -- see
  // claimUserBillingTurn/releaseUserBillingTurn in credit-ledger.ts.
  // Null means no turn currently holds the lock.
  activeBillingRunId: text("active_billing_run_id"),
  // When the current activeBillingRunId claim was taken. Used to let a
  // new turn steal a stale lock (e.g. left behind by a crashed/orphaned
  // workflow that never reached its cleanup) after
  // BILLING_TURN_LOCK_STALE_MS -- see claimUserBillingTurn in
  // credit-ledger.ts. Never left permanently stuck.
  activeBillingRunClaimedAt: timestamp("active_billing_run_claimed_at"),
  // Persistent sub-cent usage carry. Billing never relies on workflow
  // process memory, so crashes and durable replays cannot lose fractions.
  billingAccruedMicros: integer("billing_accrued_micros").notNull().default(0),
  // --- Client Geo, Network & Device Telemetry ---
  lastCountry: text("last_country"),
  lastRegion: text("last_region"),
  lastCity: text("last_city"),
  lastTimezone: text("last_timezone"),
  lastIpAddress: text("last_ip_address"),
  lastUserAgent: text("last_user_agent"),
  lastDeviceType: text("last_device_type"),
  lastBrowser: text("last_browser"),
  lastOs: text("last_os"),
  lastSeenAt: timestamp("last_seen_at"),
  signupCountry: text("signup_country"),
  signupIp: text("signup_ip"),
  lastLocale: text("last_locale"),
  lastLatitude: text("last_latitude"),
  lastLongitude: text("last_longitude"),
  lastAsn: text("last_asn"),
  firstReferrer: text("first_referrer"),
  lastViewport: text("last_viewport"),
  lastScreen: text("last_screen"),
  lastTheme: text("last_theme"),
  lastNetworkType: text("last_network_type"),
  lastCpuCores: integer("last_cpu_cores"),
  lastMemoryGb: real("last_memory_gb"),
  lastPixelRatio: real("last_pixel_ratio"),
  utmSource: text("utm_source"),
  utmMedium: text("utm_medium"),
  utmCampaign: text("utm_campaign"),
  totalRequests: integer("total_requests").notNull().default(0),
});

// oauth provider accounts
export const accounts = pgTable("accounts", {
  id: text("id").primaryKey(),
  accountId: text("account_id").notNull(),
  providerId: text("provider_id").notNull(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  accessToken: text("access_token"),
  refreshToken: text("refresh_token"),
  idToken: text("id_token"),
  accessTokenExpiresAt: timestamp("access_token_expires_at"),
  refreshTokenExpiresAt: timestamp("refresh_token_expires_at"),
  scope: text("scope"),
  password: text("password"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

// better-auth sessions
export const authSessions = pgTable("auth_sessions", {
  id: text("id").primaryKey(),
  expiresAt: timestamp("expires_at").notNull(),
  token: text("token").notNull().unique(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
  ipAddress: text("ip_address"),
  userAgent: text("user_agent"),
  country: text("country"),
  city: text("city"),
  deviceType: text("device_type"),
  browser: text("browser"),
  os: text("os"),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
});

// better-auth verification tokens
export const verification = pgTable("verification", {
  id: text("id").primaryKey(),
  identifier: text("identifier").notNull(),
  value: text("value").notNull(),
  expiresAt: timestamp("expires_at").notNull(),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export const githubInstallations = pgTable(
  "github_installations",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    installationId: integer("installation_id").notNull(),
    accountLogin: text("account_login").notNull(),
    accountType: text("account_type", {
      enum: ["User", "Organization"],
    }).notNull(),
    repositorySelection: text("repository_selection", {
      enum: ["all", "selected"],
    }).notNull(),
    installationUrl: text("installation_url"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("github_installations_user_installation_idx").on(
      table.userId,
      table.installationId,
    ),
    uniqueIndex("github_installations_user_account_idx").on(
      table.userId,
      table.accountLogin,
    ),
  ],
);

export const vercelProjectLinks = pgTable(
  "vercel_project_links",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    repoOwner: text("repo_owner").notNull(),
    repoName: text("repo_name").notNull(),
    projectId: text("project_id").notNull(),
    projectName: text("project_name").notNull(),
    teamId: text("team_id"),
    teamSlug: text("team_slug"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.userId, table.repoOwner, table.repoName],
    }),
  ],
);

export const projects = pgTable(
  "projects",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    // Optional GitHub repository backing this project. When set, importing a
    // repo creates a project entry without eagerly creating an empty chat.
    repoOwner: text("repo_owner"),
    repoName: text("repo_name"),
    defaultBranch: text("default_branch"),
    sandboxTier: text("sandbox_tier", {
      enum: ["standard", "heavy"],
    })
      .notNull()
      .default("standard"),
    sandboxSize: text("sandbox_size", {
      enum: ["1x4", "2x8", "4x16"],
    })
      .notNull()
      .default("1x4"),
    sandboxSizeMode: text("sandbox_size_mode", {
      enum: ["session_boost", "pinned"],
    })
      .notNull()
      .default("session_boost"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [
    index("projects_user_created_idx").on(table.userId, table.createdAt),
  ],
);

export type Project = typeof projects.$inferSelect;
export type NewProject = typeof projects.$inferInsert;

export const sessions = pgTable(
  "sessions",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    projectId: text("project_id").references(() => projects.id, {
      onDelete: "set null",
    }),
    title: text("title").notNull(),
    status: text("status", {
      enum: ["running", "completed", "failed", "archived"],
    })
      .notNull()
      .default("completed"),
    // Repository info
    repoOwner: text("repo_owner"),
    repoName: text("repo_name"),
    branch: text("branch"),
    cloneUrl: text("clone_url"),
    vercelProjectId: text("vercel_project_id"),
    vercelProjectName: text("vercel_project_name"),
    vercelTeamId: text("vercel_team_id"),
    vercelTeamSlug: text("vercel_team_slug"),
    // Whether this session uses a new auto-generated branch
    isNewBranch: boolean("is_new_branch").default(false).notNull(),
    // Optional per-session override for auto commit + push behavior.
    // null means "use the user's default preference".
    autoCommitPushOverride: boolean("auto_commit_push_override"),
    // Optional per-session override for auto PR creation after auto-commit.
    // null means "use the user's default preference".
    autoCreatePrOverride: boolean("auto_create_pr_override"),
    // Optional per-session override for the permission mode. null means
    // "use the user's default preference" (userPreferences.defaultPermissionMode).
    // "ask": gate dangerous bash, .env reads/writes, and every web_fetch
    //   (unchanged legacy default behavior).
    // "autoAccept": skip the web_fetch approval gate only -- it's the
    //   noisiest one, firing on every single outbound request -- while
    //   still gating dangerous bash and .env access.
    // "fullAccess": skip every approval gate entirely.
    // Deprecated 2026-08-12: autoApproveToolsOverride (boolean) is
    // superseded by this 3-way enum. Left in place, unread, for one
    // release cycle in case any in-flight session still has it set;
    // safe to drop in a later migration.
    autoApproveToolsOverride: boolean("auto_approve_tools_override"),
    permissionModeOverride: text("permission_mode_override", {
      enum: ["ask", "autoAccept", "fullAccess"],
    }),
    globalSkillRefs: jsonb("global_skill_refs")
      .$type<GlobalSkillRef[]>()
      .notNull()
      .default([]),
    // Unified sandbox state
    sandboxState: jsonb("sandbox_state").$type<SandboxState>(),
    // Lifecycle orchestration state for sandbox management
    lifecycleState: text("lifecycle_state", {
      enum: [
        "provisioning",
        "active",
        "hibernating",
        "hibernated",
        "restoring",
        // Added 2026-08-25: session's sandbox is being proactively moved
        // to a fresh sandbox ahead of the Hobby plan's hard 45-min
        // session cap. See lib/sandbox/migration.ts.
        "migrating",
        "archived",
        "failed",
      ],
    }),
    lifecycleVersion: integer("lifecycle_version").notNull().default(0),
    lastActivityAt: timestamp("last_activity_at"),
    sandboxExpiresAt: timestamp("sandbox_expires_at"),
    hibernateAfter: timestamp("hibernate_after"),
    lifecycleRunId: text("lifecycle_run_id"),
    sandboxProvisioningRunId: text("sandbox_provisioning_run_id"),
    lifecycleError: text("lifecycle_error"),
    // Added 2026-08-29: consecutive migration-attempt failure count, so
    // sandboxLifecycleWorkflow (apps/web/app/workflows/sandbox-lifecycle.ts)
    // can back off exponentially and eventually give up instead of
    // hot-retrying performSandboxMigration every
    // SANDBOX_LIFECYCLE_MIN_SLEEP_MS (5s) forever on a migration that
    // keeps failing. Reset to 0 on any successful migration or fresh
    // active-lifecycle state. See lib/sandbox/migration.ts.
    migrationFailureCount: integer("migration_failure_count")
      .notNull()
      .default(0),
    // Added 2026-08-25: durable record of the in-flight bash command (if
    // any) running in this session's sandbox, so a process other than
    // the one that started it (the lifecycle workflow, ahead of the
    // hard session-duration cap) can find and kill it before migrating
    // the workspace to a fresh sandbox. Cleared once the command
    // finishes or a migration completes. See lib/sandbox/migration.ts
    // and packages/agent/tools/bash.ts.
    activeSandboxCommand: jsonb("active_sandbox_command").$type<{
      cmdId: string;
      command: string;
      cwd: string;
      startedAt: number;
      remoteCmdId?: string;
      cancellationRequested?: boolean;
      workflowRunId?: string;
    } | null>(),
    // Git stats (for display in session list)
    linesAdded: integer("lines_added").default(0),
    linesRemoved: integer("lines_removed").default(0),
    // PR info if created
    prNumber: integer("pr_number"),
    prStatus: text("pr_status", {
      enum: ["open", "merged", "closed"],
    }),
    // Snapshot info (for cached snapshots feature)
    snapshotUrl: text("snapshot_url"),
    snapshotCreatedAt: timestamp("snapshot_created_at"),
    snapshotSizeBytes: integer("snapshot_size_bytes"),
    // Cached diff for offline viewing
    cachedDiff: jsonb("cached_diff"),
    cachedDiffUpdatedAt: timestamp("cached_diff_updated_at"),
    // Session origin kind: isolates automated runs and PR reviews from the main sidebar
    kind: text("kind", {
      enum: ["interactive", "automation", "pr_review"],
    })
      .default("interactive")
      .notNull(),
    // Read-only GitHub mode enforced during unattended PR review runs; unlocked when user clicks "Fix in Entry"
    readOnlyGithub: boolean("read_only_github").default(false).notNull(),
    // Timestamps
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [
    index("sessions_user_id_idx").on(table.userId),
    index("sessions_user_kind_idx").on(table.userId, table.kind),
  ],
);

/** Physical allocation admission. Waiting rows consume no VM or vCPU. A
 * reserved/uncertain row is retained until a fenced provider result is proven. */
export const sandboxAdmissions = pgTable(
  "sandbox_admissions",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "restrict" }),
    sequence: bigserial("sequence", { mode: "number" }).notNull(),
    status: text("status", {
      enum: ["waiting", "reserved", "uncertain"],
    }).notNull(),
    requestedVcpus: integer("requested_vcpus").notNull(),
    ownerToken: text("owner_token"),
    machineName: text("machine_name"),
    dispatchEvidence:
      jsonb("dispatch_evidence").$type<SandboxDispatchEvidence>(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
    expiresAt: timestamp("expires_at").notNull(),
  },
  (table) => [
    uniqueIndex("sandbox_admissions_session_idx").on(table.sessionId),
    index("sandbox_admissions_user_sequence_idx").on(
      table.userId,
      table.sequence,
    ),
  ],
);

export const chats = pgTable(
  "chats",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    modelId: text("model_id"),
    // Per-chat reasoning-effort preference (e.g. "low"/"medium"/"high"/
    // "xhigh", or a boolean-style "on"/"off" for models that only support
    // toggling thinking rather than graduated effort). Null means "use the
    // model's default reasoning behavior" -- see lib/model-reasoning.ts for
    // the per-model capability catalog and validation.
    reasoningEffort: text("reasoning_effort"),
    activeStreamId: text("active_stream_id"),
    // The workflow binds its actual assistant message before emitting the
    // start chunk. Pairing with the run prevents stale identity on handoff.
    activeAssistantIdentity: jsonb("active_assistant_identity").$type<{
      workflowRunId: string;
      assistantMessageId: string;
    }>(),
    // Retain the authorized just-settled stream when ownership clears. The
    // workflow analytics record may arrive after the client reconnects.
    lastSettledStreamId: text("last_settled_stream_id"),
    // Monotonic transcript checkpoint, not activity/heartbeat time. Updated
    // in the same transaction as genuinely changed assistant content.
    assistantCheckpointRevision: integer("assistant_checkpoint_revision")
      .notNull()
      .default(0),
    // Durable run lifecycle, written ONLY by the workflow (plus the API
    // route that enqueues it) -- never by the client. This, not
    // active_stream_id, is what a viewer trusts: the client is a viewer,
    // the workflow owns execution. "idle" = no run; "queued" = enqueued
    // but not yet started; "running"; "sleeping"/"resuming" = suspended
    // on a wait (sleep/hook) -- declared now, wired when the first real
    // wait lands; terminal = completed|failed|cancelled.
    status: text("status", {
      enum: [
        "idle",
        "queued",
        "running",
        "sleeping",
        "resuming",
        "completed",
        "failed",
        "cancelled",
      ],
    })
      .notNull()
      .default("idle"),
    // When `status` last changed. Lets a viewer detect a wedged run
    // (status=running but untouched for a long time) without asking the
    // Workflow SDK for run state on every poll.
    runStatusUpdatedAt: timestamp("run_status_updated_at"),
    // Prompts the user wrote while a turn was running, kept on the server
    // instead of in component state. The composer queue used to live in
    // useState and was wiped on chat switch or reload, so a message typed
    // during a long turn simply vanished -- and a second device could
    // never see it. Shape: [{ id, text, modelId?, createdAt }] or null.
    // Drained by the viewer when the chat is idle; see POST /api/chat/:id/queue.
    queuedPrompts: jsonb("queued_prompts"),
    lastAssistantMessageAt: timestamp("last_assistant_message_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [index("chats_session_id_idx").on(table.sessionId)],
);

// Phase 1 shadow journal: one lazy, transactionally advanced head per chat.
// Separate tables intentionally do not add a required field to legacy chat
// reads, allowing old pinned workflow code to settle unchanged.
export const chatContinuityHeads = pgTable(
  "chat_continuity_heads",
  {
    chatId: text("chat_id")
      .primaryKey()
      .references(() => chats.id, { onDelete: "cascade" }),
    lastSequence: bigint("last_sequence", { mode: "bigint" }).notNull(),
  },
  (table) => [
    check("chat_continuity_head_positive", sql`${table.lastSequence} > 0`),
  ],
);

export const chatContinuityEvents = pgTable(
  "chat_continuity_events",
  {
    chatId: text("chat_id")
      .notNull()
      .references(() => chats.id, { onDelete: "cascade" }),
    sequence: bigint("sequence", { mode: "bigint" }).notNull(),
    tenantId: text("tenant_id").notNull(),
    version: integer("version").notNull(),
    kind: text("kind", {
      enum: [
        "queue_prompt_accepted",
        "assistant_terminal_settled",
        "queued_prompt_materialized",
      ],
    }).notNull(),
    commandId: text("command_id").notNull(),
    payloadHash: text("payload_hash").notNull(),
    // Count of the legacy queue projection after this admission/materialization;
    // not a claim that other queue mutations have been journaled yet.
    queueAfterCount: integer("queue_after_count"),
    // Terminal-only evidence: command_id identifies the settled workflow run.
    assistantMessageId: text("assistant_message_id"),
    terminalStatus: text("terminal_status", { enum: ["completed", "failed"] }),
    appliedCheckpointRevision: integer("applied_checkpoint_revision"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.chatId, table.sequence] }),
    uniqueIndex("chat_continuity_kind_command_idx").on(
      table.chatId,
      table.kind,
      table.commandId,
    ),
    check(
      "chat_continuity_event_sequence_positive",
      sql`${table.sequence} > 0`,
    ),
    check(
      "chat_continuity_event_v1_shape",
      sql`(${table.version} = 1 and (
      (${table.kind} = 'queue_prompt_accepted' and ${table.queueAfterCount} is not null and ${table.queueAfterCount} between 1 and 20 and ${table.assistantMessageId} is null and ${table.terminalStatus} is null and ${table.appliedCheckpointRevision} is null)
      or
      (${table.kind} = 'assistant_terminal_settled' and ${table.queueAfterCount} is null and ${table.assistantMessageId} is not null and octet_length(${table.assistantMessageId}) between 1 and 256 and ${table.terminalStatus} is not null and ${table.terminalStatus} in ('completed', 'failed') and ${table.appliedCheckpointRevision} is not null and ${table.appliedCheckpointRevision} >= 0)
      or
      (${table.kind} = 'queued_prompt_materialized' and ${table.queueAfterCount} is not null and ${table.queueAfterCount} >= 0 and ${table.assistantMessageId} is null and ${table.terminalStatus} is null and ${table.appliedCheckpointRevision} is null)
    )) or (${table.version} = 2 and ${table.kind} = 'queued_prompt_materialized' and ${table.queueAfterCount} is not null and ${table.queueAfterCount} between 0 and 19 and ${table.assistantMessageId} is null and ${table.terminalStatus} is null and ${table.appliedCheckpointRevision} is null)`,
    ),
    check(
      "chat_continuity_event_command_bound",
      sql`octet_length(${table.commandId}) between 1 and 256`,
    ),
    check(
      "chat_continuity_event_hash_format",
      sql`${table.payloadHash} ~ '^[0-9a-f]{64}$'`,
    ),
  ],
);

// Dormant automatic segment admission. Direct user ingress and managed review
// records retain their own authority; this key identifies one predecessor.
export const chatSegmentHandoffIntents = pgTable(
  "chat_segment_handoff_intents",
  {
    sourceRunId: text("source_run_id").primaryKey(),
    intentId: uuid("intent_id").notNull().unique(),
    hookToken: text("hook_token").notNull().unique(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    chatId: text("chat_id")
      .notNull()
      .references(() => chats.id, { onDelete: "cascade" }),
    assistantId: text("assistant_id").notNull(),
    nextStepOffset: integer("next_step_offset").notNull(),
    launchDigest: text("launch_digest").notNull(),
    checkpointDigest: text("checkpoint_digest").notNull(),
    checkpointRevision: integer("checkpoint_revision").notNull(),
    state: text("state", { enum: ["starting", "bound"] }).notNull(),
    successorRunId: text("successor_run_id").unique(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [
    check(
      "segment_handoff_identity_bound",
      sql`octet_length(${t.sourceRunId}) between 1 and 256 and octet_length(${t.assistantId}) between 1 and 256 and octet_length(${t.hookToken}) between 16 and 128 and ${t.nextStepOffset}>=0 and ${t.checkpointRevision}>=0 and ${t.launchDigest} ~ '^[0-9a-f]{64}$' and ${t.checkpointDigest} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      "segment_handoff_state_shape",
      sql`(${t.state}='starting' and ${t.successorRunId} is null) or (${t.state}='bound' and ${t.successorRunId} is not null and ${t.successorRunId}<>${t.sourceRunId} and octet_length(${t.successorRunId}) between 1 and 256)`,
    ),
    index("segment_handoff_chat_idx").on(t.chatId),
  ],
);

// Unwired direct-ingress attempt foundation. Separate from the journal and
// legacy status/stream projection; no enrollment or runtime reader by default.
export const chatIngressAttemptHeads = pgTable(
  "chat_ingress_attempt_heads",
  {
    chatId: text("chat_id")
      .primaryKey()
      .references(() => chats.id, { onDelete: "cascade" }),
    tenantId: text("tenant_id").notNull(),
    sessionId: text("session_id").notNull(),
    ownershipEpoch: uuid("ownership_epoch").defaultRandom().notNull(),
    revision: bigint("revision", { mode: "bigint" })
      .notNull()
      .default(sql`0`),
  },
  (table) => [
    check(
      "chat_ingress_revision_safe",
      sql`${table.revision} between 0 and 9007199254740991`,
    ),
  ],
);

export const chatIngressAttempts = pgTable(
  "chat_ingress_attempts",
  {
    chatId: text("chat_id").notNull(),
    attemptId: text("attempt_id").notNull(),
    commandId: text("command_id").notNull(),
    userMessageId: text("user_message_id").notNull(),
    payloadHash: text("payload_hash").notNull(),
    mode: text("mode", { enum: ["new", "regenerate"] }).notNull(),
    status: text("status", {
      enum: [
        "pending",
        "prepared",
        "dispatching",
        "dispatch_unknown",
        "run_bound",
        "running",
        "cancel_requested",
        "cancelled",
        "completed",
        "failed",
      ],
    }).notNull(),
    prepared: boolean("prepared").notNull().default(false),
    reservationId: text("reservation_id"),
    runId: text("run_id"),
    gateId: text("gate_id"),
    hookRecoveryInvalidated: boolean("hook_recovery_invalidated")
      .notNull()
      .default(false),
  },
  (table) => [
    primaryKey({ columns: [table.chatId, table.attemptId] }),
    foreignKey({
      columns: [table.chatId],
      foreignColumns: [chatIngressAttemptHeads.chatId],
      name: "chat_ingress_attempt_head_fk",
    }).onDelete("cascade"),
    uniqueIndex("chat_ingress_command_idx").on(table.chatId, table.commandId),
    index("chat_ingress_message_idx").on(table.chatId, table.userMessageId),
    uniqueIndex("chat_ingress_one_open_idx")
      .on(table.chatId)
      .where(sql`${table.status} not in ('cancelled','completed','failed')`),
    uniqueIndex("chat_ingress_reservation_idx")
      .on(table.chatId, table.reservationId)
      .where(sql`${table.reservationId} is not null`),
    uniqueIndex("chat_ingress_run_idx")
      .on(table.runId)
      .where(sql`${table.runId} is not null`),
    check(
      "chat_ingress_identity_bound",
      sql`octet_length(${table.attemptId}) between 1 and 256 and octet_length(${table.commandId}) between 1 and 256 and ${table.attemptId} <> ${table.commandId} and octet_length(${table.userMessageId}) between 1 and 256 and ${table.payloadHash} ~ '^[0-9a-f]{64}$' and ${table.mode} in ('new','regenerate') and (${table.reservationId} is null or octet_length(${table.reservationId}) between 1 and 256) and (${table.runId} is null or octet_length(${table.runId}) between 1 and 256) and (${table.gateId} is null or octet_length(${table.gateId}) between 1 and 256)`,
    ),
    check(
      "chat_ingress_state_shape",
      sql`(
      (${table.status} = 'pending' and not ${table.prepared} and ${table.reservationId} is null and ${table.runId} is null and ${table.gateId} is null)
      or (${table.status} = 'prepared' and ${table.prepared} and ${table.reservationId} is null and ${table.runId} is null and ${table.gateId} is null)
      or (${table.status} in ('dispatching','dispatch_unknown') and ${table.prepared} and ${table.reservationId} is not null and ${table.runId} is null and ${table.gateId} is null)
      or (${table.status} = 'run_bound' and ${table.prepared} and ${table.reservationId} is not null and ${table.runId} is not null and ${table.gateId} is null)
      or (${table.status} = 'running' and ${table.prepared} and ${table.reservationId} is not null and ${table.runId} is not null and ${table.gateId} is not null)
      or (${table.status} = 'cancel_requested' and ${table.prepared} and ${table.reservationId} is not null and (${table.gateId} is null or ${table.runId} is not null))
      or (${table.status} in ('cancelled','failed') and ${table.reservationId} is null and ${table.runId} is null and ${table.gateId} is null)
      or (${table.status} in ('cancelled','failed','completed') and ${table.prepared} and ${table.reservationId} is not null and ${table.runId} is not null)
    ) and (not ${table.hookRecoveryInvalidated} or ${table.reservationId} is not null)`,
    ),
  ],
);

export const shares = pgTable(
  "shares",
  {
    id: text("id").primaryKey(),
    chatId: text("chat_id")
      .notNull()
      .references(() => chats.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [uniqueIndex("shares_chat_id_idx").on(table.chatId)],
);

export const chatMessages = pgTable("chat_messages", {
  id: text("id").primaryKey(),
  chatId: text("chat_id")
    .notNull()
    .references(() => chats.id, { onDelete: "cascade" }),
  role: text("role", {
    enum: ["user", "assistant"],
  }).notNull(),
  // Store the full message parts as JSON for flexibility
  parts: jsonb("parts").notNull(),
  // Message metadata: totalMessageUsage, totalMessageCost, stepBreakdown,
  // turnSpendCapped, windowExhausted, creditExhausted, turnTimedOut, etc.
  // Persisted so a page reload shows the same cost/tokens as before reload.
  metadata: jsonb("metadata"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

// Staged queue V2 materialization lifetime binding. A journal event stays
// immutable after user-row deletion; this binding disappears with the exact
// row, so a later same-ID insertion cannot inherit its receipt. Not a start
// attempt ledger or release authority.
export const chatQueueMaterializationBindings = pgTable(
  "chat_queue_materialization_bindings",
  {
    messageId: text("message_id")
      .primaryKey()
      .references(() => chatMessages.id, { onDelete: "cascade" }),
    chatId: text("chat_id").notNull(),
    sequence: bigint("sequence", { mode: "bigint" }).notNull(),
  },
  (table) => [
    foreignKey({
      columns: [table.chatId, table.sequence],
      foreignColumns: [
        chatContinuityEvents.chatId,
        chatContinuityEvents.sequence,
      ],
      name: "chat_queue_materialization_event_fk",
    }).onDelete("cascade"),
    uniqueIndex("chat_queue_materialization_event_unique").on(
      table.chatId,
      table.sequence,
    ),
  ],
);

export const chatReads = pgTable(
  "chat_reads",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    chatId: text("chat_id")
      .notNull()
      .references(() => chats.id, { onDelete: "cascade" }),
    lastReadAt: timestamp("last_read_at").notNull().defaultNow(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.chatId] }),
    index("chat_reads_chat_id_idx").on(table.chatId),
  ],
);

export const workflowRuns = pgTable(
  "workflow_runs",
  {
    id: text("id").primaryKey(),
    chatId: text("chat_id")
      .notNull()
      .references(() => chats.id, { onDelete: "cascade" }),
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    modelId: text("model_id"),
    status: text("status", {
      enum: ["completed", "aborted", "failed"],
    }).notNull(),
    startedAt: timestamp("started_at").notNull(),
    finishedAt: timestamp("finished_at").notNull(),
    totalDurationMs: integer("total_duration_ms").notNull(),
    // Raw error text (message + first stack line, capped) captured when
    // status is "failed" -- admin-only diagnostic field. Added 2026-08-20
    // after a real incident where the underlying provider/tool error was
    // unrecoverable once Vercel's Hobby-plan runtime log retention (~1hr)
    // expired, making a repeatedly-failing turn (retry hits the same
    // deterministic error every time) impossible to root-cause after the
    // fact. This is a server-side-only field -- never surfaced to the
    // chat UI (see friendly-error.ts for why raw errors must never reach
    // end users); only read by admin tooling.
    errorMessage: text("error_message"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    index("workflow_runs_chat_id_idx").on(table.chatId),
    index("workflow_runs_session_id_idx").on(table.sessionId),
    index("workflow_runs_user_id_idx").on(table.userId),
  ],
);

export const workflowRunSteps = pgTable(
  "workflow_run_steps",
  {
    id: text("id").primaryKey(),
    workflowRunId: text("workflow_run_id")
      .notNull()
      .references(() => workflowRuns.id, { onDelete: "cascade" }),
    stepNumber: integer("step_number").notNull(),
    startedAt: timestamp("started_at").notNull(),
    finishedAt: timestamp("finished_at").notNull(),
    durationMs: integer("duration_ms").notNull(),
    finishReason: text("finish_reason"),
    rawFinishReason: text("raw_finish_reason"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    index("workflow_run_steps_run_id_idx").on(table.workflowRunId),
    uniqueIndex("workflow_run_steps_run_step_idx").on(
      table.workflowRunId,
      table.stepNumber,
    ),
  ],
);

export type Session = typeof sessions.$inferSelect;
export type NewSession = typeof sessions.$inferInsert;
export type VercelProjectLink = typeof vercelProjectLinks.$inferSelect;
export type NewVercelProjectLink = typeof vercelProjectLinks.$inferInsert;
export type Chat = typeof chats.$inferSelect;
export type NewChat = typeof chats.$inferInsert;
export type Share = typeof shares.$inferSelect;
export type NewShare = typeof shares.$inferInsert;
export type ChatMessage = typeof chatMessages.$inferSelect;
export type NewChatMessage = typeof chatMessages.$inferInsert;
export type ChatRead = typeof chatReads.$inferSelect;
export type NewChatRead = typeof chatReads.$inferInsert;
export type WorkflowRun = typeof workflowRuns.$inferSelect;
export type NewWorkflowRun = typeof workflowRuns.$inferInsert;
export type WorkflowRunStep = typeof workflowRunSteps.$inferSelect;
export type NewWorkflowRunStep = typeof workflowRunSteps.$inferInsert;
export type GitHubInstallation = typeof githubInstallations.$inferSelect;
export type NewGitHubInstallation = typeof githubInstallations.$inferInsert;

// User preferences for settings
export const userPreferences = pgTable("user_preferences", {
  id: text("id").primaryKey(),
  userId: text("user_id")
    .notNull()
    .unique()
    .references(() => users.id, { onDelete: "cascade" }),
  defaultModelId: text("default_model_id"),
  defaultSubagentModelId: text("default_subagent_model_id"),
  defaultSandboxType: text("default_sandbox_type", {
    enum: ["modal", "boxd", "novita", "vercel", "boat"],
  }).default("boxd"),
  defaultDiffMode: text("default_diff_mode", {
    enum: ["unified", "split"],
  }).default("unified"),
  autoCommitPush: boolean("auto_commit_push").notNull().default(false),
  autoCreatePr: boolean("auto_create_pr").notNull().default(false),
  // Deprecated 2026-08-12: superseded by defaultPermissionMode (3-way
  // enum). Left in place, unread, for one release cycle; safe to drop
  // later. See defaultPermissionMode for the current behavior.
  autoApproveTools: boolean("auto_approve_tools").notNull().default(false),
  // "ask" (default): gate dangerous bash, .env reads/writes, and every
  //   web_fetch behind a manual approval click.
  // "autoAccept": skip the web_fetch approval gate only -- still gates
  //   dangerous bash and .env access. A middle ground for people who
  //   trust the agent's browsing but not its shell/secret access.
  // "fullAccess": skip every approval gate entirely. Explicit, informed
  //   opt-in -- removes the safety net against prompt-injection-driven
  //   secret exfiltration or destructive commands.
  defaultPermissionMode: text("default_permission_mode", {
    enum: ["ask", "autoAccept", "fullAccess"],
  })
    .notNull()
    .default("ask"),
  compactionThreshold: integer("compaction_threshold").notNull().default(95),
  alertsEnabled: boolean("alerts_enabled").notNull().default(true),
  alertSoundEnabled: boolean("alert_sound_enabled").notNull().default(true),
  publicUsageEnabled: boolean("public_usage_enabled").notNull().default(false),
  // Opt-in mode for `apps/web/app/workflows/chat.ts` / packages/agent's
  // system-prompt.ts: when on, the agent follows the guided frontend
  // workflow (design.md first, section-by-section build+audit via the
  // agent-browser skill, then a systematic states checklist) instead of
  // one-shotting frontend requests. Off by default -- it costs more
  // turns than a plain build. Users can also trigger it for a single
  // turn via an explicit phrase even when this is off; see
  // GUIDED_FRONTEND_WORKFLOW_TRIGGER_PHRASE in chat.ts.
  guidedFrontendWorkflowEnabled: boolean("guided_frontend_workflow_enabled")
    .notNull()
    .default(false),
  globalSkillRefs: jsonb("global_skill_refs")
    .$type<GlobalSkillRef[]>()
    .notNull()
    .default([]),
  // Deprecated 2026-08-11: the model-variant system was replaced by a
  // per-chat reasoningEffort column (see `chats.reasoningEffort` below).
  // Column kept as-is (unread, always []) to avoid a destructive migration;
  // safe to drop in a future cleanup pass.
  modelVariants: jsonb("model_variants")
    .$type<unknown[]>()
    .notNull()
    .default([]),
  enabledModelIds: jsonb("enabled_model_ids")
    .$type<string[]>()
    .notNull()
    .default([]),
  emailPreferences: jsonb("email_preferences")
    .$type<EmailPreferences>()
    .notNull()
    .default({
      taskCompleted: true,
      taskFailed: true,
      billingAlerts: true,
      pullRequests: true,
      securityAlerts: true,
    }),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export type UserPreferences = typeof userPreferences.$inferSelect;
export type NewUserPreferences = typeof userPreferences.$inferInsert;

// Usage tracking — one row per assistant turn (append-only)
export const usageEvents = pgTable(
  "usage_events",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    source: text("source", { enum: ["web", "desktop"] })
      .notNull()
      .default("web"),
    agentType: text("agent_type", { enum: ["main", "subagent", "image"] })
      .notNull()
      .default("main"),
    provider: text("provider"),
    modelId: text("model_id"),
    inputTokens: integer("input_tokens").notNull().default(0),
    cachedInputTokens: integer("cached_input_tokens").notNull().default(0),
    // Provider-reported writes are a portion of input_tokens, not extra input.
    // NULL means unreported (including historical and older desktop rows).
    cacheWriteInputTokens: integer("cache_write_input_tokens"),
    outputTokens: integer("output_tokens").notNull().default(0),
    // Estimated provider cost for this usage event in USD. Nullable so historical rows remain valid.
    costUsd: real("cost_usd"),
    toolCallCount: integer("tool_call_count").notNull().default(0),
    // Task attribution (added 2026-12-15). Lets admin economics join model
    // spend to the workflow run that produced it, so cost of failed and
    // aborted runs is visible in cost-per-completed-task. Nullable: rows
    // written before this change have no attribution.
    sessionId: text("session_id"),
    chatId: text("chat_id"),
    workflowRunId: text("workflow_run_id"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    index("usage_events_workflow_run_id_idx").on(table.workflowRunId),
    index("usage_events_session_id_idx").on(table.sessionId),
  ],
);

// Compaction telemetry — one row per auto-compaction firing (append-only).
// Added 2026-09-17: the owner suspected compaction never fires in
// production; these rows make every firing admin-visible (when it fired,
// on which chat/model, and how many tokens it actually saved). Written
// from chat.ts's compaction sink (see packages/agent compaction-telemetry).
export const compactionEvents = pgTable(
  "compaction_events",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    chatId: text("chat_id"),
    sessionId: text("session_id"),
    modelId: text("model_id"),
    preCompactTokens: integer("pre_compact_tokens").notNull(),
    postCompactTokens: integer("post_compact_tokens").notNull(),
    contextWindowTokens: integer("context_window_tokens").notNull(),
    threshold: real("threshold").notNull(),
    compactedToolCalls: integer("compacted_tool_calls").notNull().default(0),
    compactedAnonymousToolResults: integer("compacted_anonymous_tool_results")
      .notNull()
      .default(0),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [
    index("compaction_events_created_at_idx").on(t.createdAt),
    index("compaction_events_chat_id_idx").on(t.chatId),
  ],
);

export type UsageEvent = typeof usageEvents.$inferSelect;
export type NewUsageEvent = typeof usageEvents.$inferInsert;

// Admin-controlled per-model kill switch. A row's presence doesn't matter,
// only `disabled` -- upserted on every toggle so `updatedAt`/`updatedBy`
// always reflect the most recent change for the admin models page's audit
// trail. Model IDs are the flat gateway catalog IDs (e.g. "grok-4.5"),
// same namespace as everywhere else in this app.
export const modelOverrides = pgTable("model_overrides", {
  modelId: text("model_id").primaryKey(),
  disabled: boolean("disabled").notNull().default(false),
  updatedBy: text("updated_by").references(() => users.id, {
    onDelete: "set null",
  }),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export type ModelOverride = typeof modelOverrides.$inferSelect;
export type NewModelOverride = typeof modelOverrides.$inferInsert;

// Singleton admin kill switch for free-tier access (id is always the
// literal string "singleton" -- there is exactly one row, upserted in
// place). When `freeTierEnabled` is false, every non-admin user is
// blocked from starting new chat turns AND any turn already streaming is
// aborted mid-flight (see startStopMonitor's gate check in
// app/workflows/chat.ts) -- `disabledReason` is shown to the blocked user
// verbatim in both cases, so admins should write it as a user-facing
// sentence, not an internal note.
export const platformSettings = pgTable("platform_settings", {
  id: text("id").primaryKey(),
  freeTierEnabled: boolean("free_tier_enabled").notNull().default(true),
  disabledReason: text("disabled_reason"),
  /**
   * Model used to generate chat titles, null = code fallback
   * (FALLBACK_TITLE_MODEL_ID in app/api/generate-title/route.ts).
   * Admin-editable from Settings > Admin > Models so a title model can be
   * swapped without a deploy -- the previous hardcoded ids (deepseek-v4,
   * qwen3.8-flash, ...) each died when their gateway route disappeared
   * and title generation silently stopped with them.
   */
  titleModelId: text("title_model_id"),
  updatedBy: text("updated_by").references(() => users.id, {
    onDelete: "set null",
  }),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export type PlatformSettings = typeof platformSettings.$inferSelect;
export type NewPlatformSettings = typeof platformSettings.$inferInsert;

// --- Billing: credit ledger (every grant/topup/debit against a user's
// creditBalanceCents, for auditability and admin support) ---
export const creditTransactions = pgTable(
  "credit_transactions",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    type: text("type", {
      enum: [
        "signup_trial",
        "subscription_grant",
        "topup",
        "usage_debit",
        "sandbox_overflow",
        "grant_expiry",
        "refund",
        "admin_adjustment",
      ],
    }).notNull(),
    // Positive for credits (grants/topups/refunds), negative for debits.
    amountCents: integer("amount_cents").notNull(),
    balanceAfterCents: integer("balance_after_cents").notNull(),
    description: text("description"),
    modelId: text("model_id"),
    billingReference: text("billing_reference"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [index("credit_transactions_user_id_idx").on(table.userId)],
);

// --- Billing: credit lots. Every grant is its own bucket with an expiry;
// usage spends the soonest-expiring lot first (FEFO). Sum of remainingCents
// always equals max(users.creditBalanceCents, 0). ---
export const creditLots = pgTable(
  "credit_lots",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    kind: text("kind", {
      enum: ["plan", "free", "gifted", "purchased"],
    }).notNull(),
    originalCents: integer("original_cents").notNull(),
    remainingCents: integer("remaining_cents").notNull(),
    expiresAt: timestamp("expires_at").notNull(),
    billingReference: text("billing_reference"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    index("credit_lots_user_id_expires_at_idx").on(
      table.userId,
      table.expiresAt,
    ),
    // Composite owner FK target for the staged shared hold allocations.
    uniqueIndex("credit_lots_id_owner_idx").on(table.id, table.userId),
  ],
);

// --- Billing: idempotency + audit log for inbound provider webhooks ---
// `eventKey` is the dedupe value: the Bachs `event.id` (evt_...) for
// delivery dedupe, or a derived key like `collection.succeeded:{checkout}`
// where we want to claim a business action rather than a delivery. The
// unique index below IS the idempotency mechanism -- both the webhook and
// the callback verify path race on it, first writer wins.
// Persistent idempotency ledger for model usage. Each durable workflow
// step gets one stable reference. The unique key makes replay/retry safe,
// while billingAccruedMicros on users carries sub-cent cost across steps.
export const billingUsageEvents = pgTable(
  "billing_usage_events",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    reference: text("reference").notNull(),
    costMicros: integer("cost_micros").notNull(),
    modelId: text("model_id"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("billing_usage_events_user_reference_idx").on(
      table.userId,
      table.reference,
    ),
    index("billing_usage_events_user_id_idx").on(table.userId),
  ],
);

export const billingWebhookEvents = pgTable(
  "billing_webhook_events",
  {
    id: text("id").primaryKey(),
    eventKey: text("event_key").notNull(),
    eventType: text("event_type").notNull(),
    payload: jsonb("payload"),
    processedAt: timestamp("processed_at").defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("billing_webhook_events_event_key_idx").on(table.eventKey),
  ],
);

// --- Public benchmark page: precomputed harness-based eval results ---
// One row per benchmark execution batch (e.g. "run the suite against
// every current model"). The public /benchmarks page only ever reads
// the most recent row with status "completed" -- never triggers a live
// run itself (real harness runs are slow/costly: repo clone + real
// sandbox + real tool calls per task). Runs are kicked off by an
// admin-only action (see lib/benchmarks/run-suite.ts) or a scheduled
// job, never by public traffic.
export const benchmarkRuns = pgTable(
  "benchmark_runs",
  {
    id: text("id").primaryKey(),
    status: text("status", {
      enum: ["running", "completed", "failed"],
    })
      .notNull()
      .default("running"),
    // Which suite definition this run used -- lets us change the task
    // set over time without invalidating history (each run records the
    // shape it was actually run against).
    suiteVersion: text("suite_version").notNull(),
    // Free-text list of model IDs this run covers, for quick display
    // without joining benchmark_results.
    modelIds: jsonb("model_ids").notNull(),
    startedAt: timestamp("started_at").defaultNow().notNull(),
    finishedAt: timestamp("finished_at"),
    // Only ever set by the admin trigger -- never client-supplied.
    triggeredBy: text("triggered_by"),
    errorMessage: text("error_message"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [index("benchmark_runs_status_idx").on(table.status)],
);

// One row per (run, model, benchmark, task). Graded pass/fail is stored
// per-task so the page can aggregate however it wants (per-benchmark %,
// overall %, cost, latency) without re-grading. transcriptUrl points at
// a stored transcript (private file upload) for the "show real
// transcripts, not just a number" credibility requirement -- never
// inlines full transcripts in this table to keep rows small.
export const benchmarkResults = pgTable(
  "benchmark_results",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => benchmarkRuns.id, { onDelete: "cascade" }),
    modelId: text("model_id").notNull(),
    benchmark: text("benchmark", {
      enum: [
        "humaneval",
        "swebench_verified",
        "terminal_bench",
        "livecodebench",
        "aider_polyglot",
        "entry_tasks",
      ],
    }).notNull(),
    taskId: text("task_id").notNull(),
    passed: boolean("passed").notNull(),
    latencyMs: integer("latency_ms"),
    // Precise USD cost in millionths. Keep costCents for historical rows.
    costMicros: integer("cost_micros"),
    costCents: integer("cost_cents"),
    errorMessage: text("error_message"),
    transcriptUrl: text("transcript_url"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    index("benchmark_results_run_id_idx").on(table.runId),
    index("benchmark_results_model_id_idx").on(table.modelId),
    index("benchmark_results_benchmark_idx").on(table.benchmark),
    uniqueIndex("benchmark_results_run_model_benchmark_task_idx").on(
      table.runId,
      table.modelId,
      table.benchmark,
      table.taskId,
    ),
  ],
);

// Self-serve, user-configured MCP (Model Context Protocol) servers --
// the "paste any MCP server URL" path for extending the agent with
// external tools, as opposed to a curated vendor catalog. See
// packages/agent/tools/mcp.ts for the connector that actually uses
// these once resolved per-request, and lib/mcp/header-encryption.ts
// for why `encryptedHeaders` is encrypted rather than plain jsonb.
export const mcpServers = pgTable(
  "mcp_servers",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    // User-facing label AND the tool-namespace segment
    // (mcp__<name>__<tool>) -- kept short and slug-like on write.
    name: text("name").notNull(),
    transport: text("transport", { enum: ["http", "sse", "stdio"] }).notNull(),
    // Required for http/sse servers; null for stdio servers running inside the sandbox.
    url: text("url"),
    // Command and args for stdio MCP servers executed inside the user's sandbox.
    command: text("command"),
    args: jsonb("args").$type<string[]>(),
    // AES-256-GCM ciphertext of a Record<string, string> of env vars for stdio
    // servers (supports {{SECRET:NAME}} interpolation), or null if none.
    encryptedEnv: text("encrypted_env"),
    // AES-256-GCM ciphertext of a Record<string, string> (e.g. an
    // Authorization header carrying that server's API key), or null
    // if the server needs no auth. Never decrypted for display --
    // only decrypted server-side, per-request, right before opening
    // the MCP connection. See lib/mcp/header-encryption.ts.
    encryptedHeaders: text("encrypted_headers"),
    // Cached discovery metadata from the latest connection/test so Settings UI
    // shows discovered tool count & names cleanly without exposing credentials.
    lastToolCount: integer("last_tool_count"),
    cachedTools:
      jsonb("cached_tools").$type<{ name: string; description?: string }[]>(),
    // Independent of the underlying MCP server being reachable --
    // lets a user turn a server off without losing/re-entering its
    // config, and is checked before every request re-attempts a
    // connection to a server that's been failing.
    enabled: boolean("enabled").notNull().default(true),
    lastConnectionError: text("last_connection_error"),
    lastConnectionCheckedAt: timestamp("last_connection_checked_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [
    index("mcp_servers_user_id_idx").on(table.userId),
    uniqueIndex("mcp_servers_user_id_name_idx").on(table.userId, table.name),
  ],
);

export type McpServerRow = typeof mcpServers.$inferSelect;
export type NewMcpServerRow = typeof mcpServers.$inferInsert;

// User-managed encrypted secrets vault (API keys, webhooks, tokens) injected
// safely into sandbox execution and {{SECRET:NAME}} request templates without
// exposing plaintext secret values to the LLM context, UI GETs, or logs.
export const userSecrets = pgTable(
  "user_secrets",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    // Env-var identifier (e.g. OPENAI_API_KEY, STRIPE_SECRET_KEY).
    name: text("name").notNull(),
    // Short user-authored hint explaining what this key is for (safe to show to the agent).
    description: text("description"),
    // AES-256-GCM ciphertext using a dedicated HKDF key (lib/secrets/encryption.ts).
    encryptedValue: text("encrypted_value").notNull(),
    // Display-only redacted hint (e.g. "sk-...a1b2" or "••••••••").
    maskedHint: text("masked_hint").notNull(),
    // Optional domain allowlist enforced when using {{SECRET:NAME}} in web_fetch / MCP URLs.
    allowedHosts: jsonb("allowed_hosts").$type<string[]>(),
    // Whether to expose this secret as an ephemeral env var inside bash commands.
    injectInSandbox: boolean("inject_in_sandbox").notNull().default(true),
    usageCount: integer("usage_count").notNull().default(0),
    lastUsedAt: timestamp("last_used_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [
    index("user_secrets_user_id_idx").on(table.userId),
    uniqueIndex("user_secrets_user_id_name_idx").on(table.userId, table.name),
  ],
);

export type UserSecretRow = typeof userSecrets.$inferSelect;
export type NewUserSecretRow = typeof userSecrets.$inferInsert;

// Persists the Composio session ID we mint for each Entry user so the
// chat request path resumes the same session across turns instead of
// creating a fresh one on every message (Composio's own guidance --
// see docs/agents/lessons-learned.md and .agents/skills/composio).
// One row per user; not encrypted -- a session ID is only usable
// together with our own COMPOSIO_API_KEY (never exposed to this
// table or to the client), so it carries no standalone value if it
// leaked, unlike the mcp_servers.encryptedHeaders column above.
export const composioSessions = pgTable("composio_sessions", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  sessionId: text("session_id").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export type ComposioSessionRow = typeof composioSessions.$inferSelect;

/**
 * Cached per-user GitHub repository index (upstream open-agents #840 /
 * #792). The full repo list for a GitHub App installation is fetched
 * ONCE, stored here, and served from the DB with local filtering until
 * the TTL expires — instead of paging api.github.com on every repo
 * selector keystroke (their 30s secondary rate limit is trivially hit
 * that way).
 */
export const githubRepoIndex = pgTable(
  "github_repo_index",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    installationId: integer("installation_id").notNull(),
    repos: jsonb("repos").$type<unknown[]>().notNull(),
    fetchedAt: timestamp("fetched_at").defaultNow().notNull(),
  },
  (t) => [
    index("github_repo_index_user_installation_idx").on(
      t.userId,
      t.installationId,
    ),
  ],
);

export type GithubRepoIndexRow = typeof githubRepoIndex.$inferSelect;
export type NewComposioSessionRow = typeof composioSessions.$inferInsert;

export const feedback = pgTable("feedback", {
  id: text("id").primaryKey(),
  userId: text("user_id").references(() => users.id, { onDelete: "set null" }),
  userEmail: text("user_email"),
  userName: text("user_name"),
  category: text("category").notNull().default("general"),
  sentiment: text("sentiment").default("good"),
  title: text("title"),
  message: text("message").notNull(),
  status: text("status").notNull().default("new"),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const chatSteeringInbox = pgTable(
  "chat_steering_inbox",
  {
    id: text("id").primaryKey(),
    chatId: text("chat_id")
      .notNull()
      .references(() => chats.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    content: text("content").notNull(),
    status: text("status", { enum: ["unread", "read"] })
      .notNull()
      .default("unread"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    readAt: timestamp("read_at"),
  },
  (table) => [
    index("chat_steering_inbox_chat_status_created_idx").on(
      table.chatId,
      table.status,
      table.createdAt,
    ),
  ],
);

export type ChatSteeringInboxRow = typeof chatSteeringInbox.$inferSelect;
export type NewChatSteeringInboxRow = typeof chatSteeringInbox.$inferInsert;

// Extensible Entry plugins (per-user built-in overrides + custom JSON manifest
// plugins). Config values are AES-256-GCM encrypted server-side via
// lib/plugins/encryption.ts so secrets in plugin config never leave the server.
export const userPlugins = pgTable(
  "user_plugins",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    description: text("description").notNull(),
    category: text("category").notNull().default("custom"),
    source: text("source", { enum: ["builtin", "custom"] })
      .notNull()
      .default("custom"),
    enabled: boolean("enabled").notNull().default(true),
    manifest: jsonb("manifest").$type<PluginManifest>().notNull(),
    encryptedConfig: text("encrypted_config"),
    configKeys: jsonb("config_keys").$type<string[]>().notNull().default([]),
    triggerCount: integer("trigger_count").notNull().default(0),
    lastTriggeredAt: timestamp("last_triggered_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [
    index("user_plugins_user_id_idx").on(table.userId),
    uniqueIndex("user_plugins_user_id_slug_idx").on(table.userId, table.slug),
  ],
);

export type UserPluginRow = typeof userPlugins.$inferSelect;
export type NewUserPluginRow = typeof userPlugins.$inferInsert;

export type ComposioConnectedAccountStatus =
  | "INITIALIZING"
  | "INITIATED"
  | "ACTIVE"
  | "FAILED"
  | "EXPIRED"
  | "INACTIVE";

export type ComposioAccountType = "PRIVATE" | "SHARED";

// Tracks Composio connected account metadata per Entry user.
// Never stores OAuth access/refresh tokens — Composio manages all credentials.
export const composioConnectedAccounts = pgTable(
  "composio_connected_accounts",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    composioUserId: text("composio_user_id").notNull(),
    connectedAccountId: text("connected_account_id").notNull().unique(),
    toolkitSlug: text("toolkit_slug").notNull(),
    authConfigId: text("auth_config_id"),
    alias: text("alias"),
    accountType: text("account_type", { enum: ["PRIVATE", "SHARED"] })
      .notNull()
      .default("PRIVATE"),
    status: text("status", {
      enum: [
        "INITIALIZING",
        "INITIATED",
        "ACTIVE",
        "FAILED",
        "EXPIRED",
        "INACTIVE",
      ],
    })
      .notNull()
      .default("INITIATED"),
    isDefault: boolean("is_default").notNull().default(false),
    isDisabled: boolean("is_disabled").notNull().default(false),
    lastError: text("last_error"),
    lastVerifiedAt: timestamp("last_verified_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [
    index("composio_connected_accounts_user_toolkit_idx").on(
      table.userId,
      table.toolkitSlug,
    ),
  ],
);

export type ComposioConnectedAccountRow =
  typeof composioConnectedAccounts.$inferSelect;
export type NewComposioConnectedAccountRow =
  typeof composioConnectedAccounts.$inferInsert;

// Short-lived OAuth initiation attempts bound to an authenticated Entry user
// to prevent OAuth session fixation and verify callback ownership.
export const composioOAuthAttempts = pgTable(
  "composio_oauth_attempts",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    stateNonce: text("state_nonce").notNull(),
    toolkitSlug: text("toolkit_slug").notNull(),
    connectedAccountId: text("connected_account_id"),
    alias: text("alias"),
    accountType: text("account_type", { enum: ["PRIVATE", "SHARED"] })
      .notNull()
      .default("PRIVATE"),
    chatId: text("chat_id"),
    sessionId: text("session_id"),
    returnPath: text("return_path"),
    status: text("status", {
      enum: ["PENDING", "COMPLETED", "FAILED", "EXPIRED"],
    })
      .notNull()
      .default("PENDING"),
    expiresAt: timestamp("expires_at").notNull(),
    completedAt: timestamp("completed_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("composio_oauth_attempts_state_nonce_idx").on(table.stateNonce),
    index("composio_oauth_attempts_user_id_idx").on(table.userId),
  ],
);

export type ComposioOAuthAttemptRow = typeof composioOAuthAttempts.$inferSelect;
export type NewComposioOAuthAttemptRow =
  typeof composioOAuthAttempts.$inferInsert;

// Explicit access grants for SHARED Composio connections.
// Private connections cannot be granted; only authorized Entry users can use a shared connection.
export const composioSharedAccountGrants = pgTable(
  "composio_shared_account_grants",
  {
    id: text("id").primaryKey(),
    connectedAccountId: text("connected_account_id")
      .notNull()
      .references(() => composioConnectedAccounts.connectedAccountId, {
        onDelete: "cascade",
      }),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    granteeUserId: text("grantee_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    toolkitSlug: text("toolkit_slug").notNull(),
    revokedAt: timestamp("revoked_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("composio_shared_grants_account_grantee_idx").on(
      table.connectedAccountId,
      table.granteeUserId,
    ),
    index("composio_shared_grants_grantee_toolkit_idx").on(
      table.granteeUserId,
      table.toolkitSlug,
    ),
  ],
);

export type ComposioSharedAccountGrantRow =
  typeof composioSharedAccountGrants.$inferSelect;
export type NewComposioSharedAccountGrantRow =
  typeof composioSharedAccountGrants.$inferInsert;

// Durable anchor summaries persisted across workflow turns and steps so
// multi-turn conversations can resume from a compact verified checkpoint
// instead of re-sending or re-summarizing stale history on every request.
export const compactionCheckpoints = pgTable(
  "compaction_checkpoints",
  {
    id: text("id").primaryKey(),
    chatId: text("chat_id")
      .notNull()
      .references(() => chats.id, { onDelete: "cascade" }),
    sessionId: text("session_id").references(() => sessions.id, {
      onDelete: "cascade",
    }),
    summaryText: text("summary_text").notNull(),
    compactedUpToMessageCount: integer(
      "compacted_up_to_message_count",
    ).notNull(),
    compactedUpToMessageId: text("compacted_up_to_message_id"),
    preTokens: integer("pre_tokens").notNull(),
    postTokens: integer("post_tokens").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    index("compaction_checkpoints_chat_created_idx").on(
      table.chatId,
      table.createdAt,
    ),
  ],
);

// Unwired compaction publication foundation. Does not replace legacy reader,
// run ownership or the separate continuity journal.
export const chatCompactionPublicationHeads = pgTable(
  "chat_compaction_publication_heads",
  {
    chatId: text("chat_id")
      .primaryKey()
      .references(() => chats.id, { onDelete: "cascade" }),
    generation: bigint("generation", { mode: "bigint" })
      .notNull()
      .default(sql`0`),
  },
  (table) => [
    check(
      "chat_compaction_generation_nonnegative",
      sql`${table.generation} >= 0`,
    ),
  ],
);

export const chatCompactionAttempts = pgTable(
  "chat_compaction_attempts",
  {
    chatId: text("chat_id").notNull(),
    attemptId: text("attempt_id").notNull(),
    attemptEpoch: uuid("attempt_epoch").defaultRandom().notNull(),
    commandId: text("command_id").notNull(),
    kind: text("kind", { enum: ["manual", "automatic"] }).notNull(),
    actorId: text("actor_id").notNull(),
    tenantId: text("tenant_id").notNull(),
    sessionId: text("session_id").notNull(),
    runId: text("run_id"),
    requestHash: text("request_hash").notNull(),
    sourceDigest: text("source_digest").notNull(),
    prefixDigest: text("prefix_digest").notNull(),
    lifecycleDigest: text("lifecycle_digest").notNull(),
    sourceCount: integer("source_count").notNull(),
    boundaryId: text("boundary_id").notNull(),
    boundaryCount: integer("boundary_count").notNull(),
    baseGeneration: bigint("base_generation", { mode: "bigint" }).notNull(),
    predecessorId: text("predecessor_id"),
    status: text("status", {
      enum: [
        "reserved",
        "dispatched",
        "unknown",
        "published",
        "stale",
        "failed",
        "cancelled",
      ],
    }).notNull(),
    resultHash: text("result_hash"),
    checkpointId: text("checkpoint_id"),
    noticeId: text("notice_id"),
    publishedGeneration: bigint("published_generation", { mode: "bigint" }),
  },
  (table) => [
    primaryKey({ columns: [table.chatId, table.attemptId] }),
    foreignKey({
      columns: [table.chatId],
      foreignColumns: [chatCompactionPublicationHeads.chatId],
      name: "chat_compaction_attempt_head_fk",
    }).onDelete("cascade"),
    uniqueIndex("chat_compaction_command_idx").on(
      table.chatId,
      table.commandId,
    ),
    uniqueIndex("chat_compaction_one_manual_idx")
      .on(table.chatId)
      .where(
        sql`${table.kind} = 'manual' and ${table.status} in ('reserved','dispatched','unknown')`,
      ),
    uniqueIndex("chat_compaction_one_auto_idx")
      .on(table.chatId, table.runId)
      .where(
        sql`${table.kind} = 'automatic' and ${table.status} in ('reserved','dispatched','unknown')`,
      ),
    uniqueIndex("chat_compaction_generation_idx")
      .on(table.chatId, table.publishedGeneration)
      .where(sql`${table.publishedGeneration} is not null`),
    check(
      "chat_compaction_attempt_identity",
      sql`octet_length(${table.attemptId}) between 1 and 256 and octet_length(${table.commandId}) between 1 and 256 and ${table.attemptId} <> ${table.commandId} and octet_length(${table.boundaryId}) between 1 and 256 and ${table.requestHash} ~ '^[0-9a-f]{64}$' and ${table.sourceDigest} ~ '^[0-9a-f]{64}$' and ${table.prefixDigest} ~ '^[0-9a-f]{64}$' and ${table.lifecycleDigest} ~ '^[0-9a-f]{64}$' and ${table.baseGeneration} >= 0 and ${table.sourceCount} between 2 and 1024 and ${table.boundaryCount} between 1 and ${table.sourceCount} and ((${table.kind} = 'manual' and ${table.runId} is null) or (${table.kind} = 'automatic' and ${table.runId} is not null and octet_length(${table.runId}) between 1 and 256))`,
    ),
    check(
      "chat_compaction_attempt_shape",
      sql`((${table.status} in ('reserved','dispatched','unknown','stale','failed','cancelled') and ${table.resultHash} is null and ${table.checkpointId} is null and ${table.noticeId} is null and ${table.publishedGeneration} is null) or (${table.status} = 'published' and ${table.resultHash} is not null and ${table.resultHash} ~ '^[0-9a-f]{64}$' and ${table.checkpointId} is not null and ${table.noticeId} is not null and ${table.publishedGeneration} is not null and ${table.publishedGeneration} > ${table.baseGeneration}))`,
    ),
  ],
);

export type CompactionCheckpointRow = typeof compactionCheckpoints.$inferSelect;
export type NewCompactionCheckpointRow =
  typeof compactionCheckpoints.$inferInsert;

// Per-run Vercel Workflow observability: tracks exact step counts by step name,
// estimated Workflow Events (3/step + 3/run), serialized payload bytes, retries,
// duration, and finish reason so admins can see what burns the 50K monthly quota.
export const workflowRunTelemetry = pgTable(
  "workflow_run_telemetry",
  {
    id: text("id").primaryKey(),
    workflowRunId: text("workflow_run_id").notNull(),
    chatId: text("chat_id").notNull(),
    sessionId: text("session_id").notNull(),
    userId: text("user_id").notNull(),
    modelId: text("model_id"),
    segmentIndex: integer("segment_index").notNull().default(0),
    llmSteps: integer("llm_steps").notNull().default(0),
    totalStepCalls: integer("total_step_calls").notNull().default(0),
    estimatedEvents: integer("estimated_events").notNull().default(0),
    retryRecoveries: integer("retry_recoveries").notNull().default(0),
    totalSerializedBytes: integer("total_serialized_bytes")
      .notNull()
      .default(0),
    maxStepInputBytes: integer("max_step_input_bytes").notNull().default(0),
    durationMs: integer("duration_ms").notNull().default(0),
    finishReason: text("finish_reason").notNull().default("unknown"),
    stepCountsJson: jsonb("step_counts_json")
      .$type<Record<string, number>>()
      .notNull()
      .default({}),
    phaseTimingJson:
      jsonb("phase_timing_json").$type<
        import("@/lib/chat/agent-phase-timing").AggregateAgentPhaseTiming
      >(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    index("workflow_run_telemetry_created_idx").on(table.createdAt),
    index("workflow_run_telemetry_user_created_idx").on(
      table.userId,
      table.createdAt,
    ),
    index("workflow_run_telemetry_chat_idx").on(table.chatId),
  ],
);

export type WorkflowRunTelemetryRow = typeof workflowRunTelemetry.$inferSelect;
export type NewWorkflowRunTelemetryRow =
  typeof workflowRunTelemetry.$inferInsert;

// Opt-in operational capture of admitted Auto decisions. This is not a
// training dataset: only derived task/budget features, no raw customer input.
export const autoDecisionObservations = pgTable(
  "auto_decision_observations",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    chatId: text("chat_id")
      .notNull()
      .references(() => chats.id, { onDelete: "cascade" }),
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    userMessageId: text("user_message_id")
      .notNull()
      .references(() => chatMessages.id, { onDelete: "cascade" }),
    assistantMessageId: text("assistant_message_id").notNull(),
    originWorkflowRunId: text("origin_workflow_run_id").notNull(),
    observation: jsonb("observation")
      .$type<
        import("@/lib/model-routing/auto-observation").AutoDecisionObservation
      >()
      .notNull(),
    trainingEligible: boolean("training_eligible").notNull().default(false),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    expiresAt: timestamp("expires_at")
      .notNull()
      .default(sql`(now() + interval '30 days')`),
  },
  (t) => [
    uniqueIndex("auto_decision_owner_turn_unique").on(
      t.userId,
      t.chatId,
      t.userMessageId,
    ),
    index("auto_decision_expiration_idx").on(t.expiresAt),
    check("auto_decision_training_disabled", sql`NOT ${t.trainingEligible}`),
  ],
);

// Admin-owned, explicit operational pilot consent. This is NOT consent
// to model training and cannot be enabled by the routing workflow itself.
export const snapPilotConsents = pgTable(
  "snap_pilot_consents",
  {
    userId: text("user_id")
      .primaryKey()
      .references(() => users.id, { onDelete: "cascade" }),
    revision: text("revision").notNull(),
    enabled: boolean("enabled").notNull().default(false),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
    trainingRevision: text("training_revision"),
  },
  (t) => [
    check(
      "snap_pilot_training_consent_revision",
      sql`${t.trainingRevision} IS NULL OR ${t.trainingRevision} = 'atlas-own-native-decisions-v1'`,
    ),
  ],
);

export const snapSponsorBudgets = pgTable(
  "snap_sponsor_budgets",
  {
    id: text("id").primaryKey(),
    capMicros: integer("cap_micros").notNull(),
    accountedMicros: integer("accounted_micros").notNull().default(0),
    dispatchCount: integer("dispatch_count").notNull().default(0),
  },
  (t) => [
    check(
      "snap_sponsor_pilot_singleton",
      sql`${t.id} = 'native-snap-shadow-v1'`,
    ),
    check(
      "snap_sponsor_cap",
      sql`${t.capMicros} BETWEEN 16000 AND 1000000 AND ${t.accountedMicros} BETWEEN 0 AND ${t.capMicros} AND ${t.dispatchCount} BETWEEN 0 AND 100`,
    ),
  ],
);

export const snapRuntimeDispatches = pgTable(
  "snap_runtime_dispatches",
  {
    operationId: text("operation_id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    chatId: text("chat_id")
      .notNull()
      .references(() => chats.id, { onDelete: "cascade" }),
    userMessageId: text("user_message_id")
      .notNull()
      .references(() => chatMessages.id, { onDelete: "cascade" }),
    assistantMessageId: text("assistant_message_id").notNull(),
    originWorkflowRunId: text("origin_workflow_run_id").notNull(),
    consentRevision: text("consent_revision").notNull(),
    baselineModelId: text("baseline_model_id").notNull(),
    requestBody: text("request_body"),
    status: text("status", {
      enum: ["dispatching", "unknown", "settled", "preflight_failed"],
    }).notNull(),
    receiptId: text("receipt_id"),
    accountedMicros: integer("accounted_micros").notNull(),
    inputTokens: integer("input_tokens"),
    result:
      jsonb("result").$type<
        import("@/lib/model-routing/snap-runtime-receipt").SnapPilotReceipt
      >(),
    fallbackReason: text("fallback_reason", {
      enum: [
        "shadow_only",
        "uncertain",
        "invalid_or_low_confidence",
        "transport_uncertain",
        "preflight_unavailable",
        "dispatch_unconfirmed",
      ],
    }).notNull(),
    trainingEligible: boolean("training_eligible").notNull().default(false),
    trainingRevision: text("training_revision"),
    executionObservation: jsonb("execution_observation").$type<
      import("@/lib/model-routing/snap-training-execution").SnapExecutionObservation
    >(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    expiresAt: timestamp("expires_at")
      .notNull()
      .default(sql`(now() + interval '30 days')`),
  },
  (t) => [
    uniqueIndex("snap_dispatch_owner_turn_unique").on(
      t.userId,
      t.chatId,
      t.userMessageId,
    ),
    uniqueIndex("snap_dispatch_receipt_unique").on(t.receiptId),
    index("snap_dispatch_expiration_idx").on(t.expiresAt),
    check(
      "snap_dispatch_request_bound",
      sql`octet_length(${t.requestBody}) <= 8192`,
    ),
    check(
      "snap_dispatch_training_revision",
      sql`(NOT ${t.trainingEligible} AND ${t.trainingRevision} IS NULL) OR (${t.trainingEligible} AND ${t.trainingRevision} IS NOT NULL AND ${t.trainingRevision} = 'atlas-own-native-decisions-v1' AND ${t.status} != 'preflight_failed')`,
    ),
    check(
      "snap_dispatch_execution_observation_bound",
      sql`${t.executionObservation} IS NULL OR (${t.trainingEligible} AND ${t.trainingRevision} = 'atlas-own-native-decisions-v1' AND ${t.status} = 'settled' AND octet_length(${t.executionObservation}::text) <= 16384)`,
    ),
    check(
      "snap_dispatch_sponsor_bounds",
      sql`${t.accountedMicros} BETWEEN 0 AND 16000`,
    ),
    check(
      "snap_dispatch_receipt_shape",
      sql`(
    (${t.status} = 'settled' AND ${t.receiptId} IS NOT NULL AND ${t.inputTokens} IS NOT NULL AND ${t.inputTokens} BETWEEN 1 AND 393216 AND ${t.accountedMicros} > 0) OR
    (${t.status} IN ('dispatching','unknown') AND ${t.receiptId} IS NULL AND ${t.inputTokens} IS NULL AND ${t.accountedMicros}=16000) OR
    (${t.status} = 'preflight_failed' AND ${t.receiptId} IS NULL AND ${t.inputTokens} IS NULL AND ${t.accountedMicros}=0)
  )`,
    ),
  ],
);

// Bounded, anomaly-only diagnostic events for chat streaming & UI glitches
// (e.g. stream-divergence, message-rollback, stream-reconnect, snapshot-reconcile).
// Server-side rate-capped per chat/run so it never floods the database.
export const chatDiagnosticEvents = pgTable(
  "chat_diagnostic_events",
  {
    id: text("id").primaryKey(),
    chatId: text("chat_id").notNull(),
    sessionId: text("session_id").notNull(),
    workflowRunId: text("workflow_run_id"),
    userId: text("user_id").notNull(),
    eventType: text("event_type").notNull(),
    detailsJson: jsonb("details_json")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    index("chat_diagnostic_events_chat_created_idx").on(
      table.chatId,
      table.createdAt,
    ),
    index("chat_diagnostic_events_run_idx").on(table.workflowRunId),
  ],
);

export type ChatDiagnosticEventRow = typeof chatDiagnosticEvents.$inferSelect;
export type NewChatDiagnosticEventRow =
  typeof chatDiagnosticEvents.$inferInsert;

// Transactional email delivery log with unique idempotencyKey so webhook/workflow
// retries never send duplicate emails and admins can inspect delivery status.
export const emailLogs = pgTable(
  "email_logs",
  {
    id: text("id").primaryKey(),
    userId: text("user_id"),
    toEmail: text("to_email").notNull(),
    template: text("template").notNull(),
    subject: text("subject").notNull(),
    idempotencyKey: text("idempotency_key").notNull().unique(),
    providerMessageId: text("provider_message_id"),
    status: text("status", { enum: ["sent", "failed", "skipped"] }).notNull(),
    errorMessage: text("error_message"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    index("email_logs_user_created_idx").on(table.userId, table.createdAt),
    index("email_logs_template_created_idx").on(
      table.template,
      table.createdAt,
    ),
  ],
);

export type EmailLogRow = typeof emailLogs.$inferSelect;
export type NewEmailLogRow = typeof emailLogs.$inferInsert;

// Lightweight native client telemetry (page views, UTM campaigns, viewport/theme,
// network speed, and rate-capped browser JS errors) captured via /api/telemetry/beacon.
export const clientTelemetryEvents = pgTable(
  "client_telemetry_events",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    visitorHash: text("visitor_hash"),
    eventType: text("event_type", {
      enum: ["page_view", "client_error", "web_vitals"],
    }).notNull(),
    path: text("path").notNull(),
    referrer: text("referrer"),
    utmSource: text("utm_source"),
    utmMedium: text("utm_medium"),
    utmCampaign: text("utm_campaign"),
    country: text("country"),
    city: text("city"),
    deviceType: text("device_type"),
    browser: text("browser"),
    os: text("os"),
    viewport: text("viewport"),
    theme: text("theme"),
    networkType: text("network_type"),
    errorMessage: text("error_message"),
    ttfbMs: integer("ttfb_ms"),
    fcpMs: integer("fcp_ms"),
    lcpMs: integer("lcp_ms"),
    cls: real("cls"),
    inpMs: integer("inp_ms"),
    timeOnPageMs: integer("time_on_page_ms"),
    cpuCores: integer("cpu_cores"),
    memoryGb: real("memory_gb"),
    pixelRatio: real("pixel_ratio"),
    clientTimezone: text("client_timezone"),
    reducedMotion: boolean("reduced_motion"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    index("client_telemetry_events_type_created_idx").on(
      table.eventType,
      table.createdAt,
    ),
    index("client_telemetry_events_user_created_idx").on(
      table.userId,
      table.createdAt,
    ),
  ],
);

export type ClientTelemetryEventRow = typeof clientTelemetryEvents.$inferSelect;
export type NewClientTelemetryEventRow =
  typeof clientTelemetryEvents.$inferInsert;

// ============================================================================
// Automations & Automated GitHub PR Reviews
// ============================================================================

export type PrReviewFinding = {
  severity: "critical" | "high" | "medium" | "low" | "nit";
  title: string;
  file?: string;
  line?: number;
  description: string;
  suggestion?: string;
};

export const automations = pgTable(
  "automations",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description"),
    prompt: text("prompt").notNull(),
    scheduleType: text("schedule_type", {
      enum: ["interval", "daily", "weekly", "cron"],
    }).notNull(),
    scheduleConfig: jsonb("schedule_config")
      .$type<{
        intervalMinutes?: number;
        hour?: number;
        minute?: number;
        daysOfWeek?: number[];
        cronExpression?: string;
      }>()
      .notNull(),
    timezone: text("timezone").default("UTC").notNull(),
    executionMode: text("execution_mode", {
      enum: ["sandbox_free", "sandbox"],
    })
      .default("sandbox_free")
      .notNull(),
    repoOwner: text("repo_owner"),
    repoName: text("repo_name"),
    repoBranch: text("repo_branch"),
    modelId: text("model_id"),
    reasoningEffort: text("reasoning_effort"),
    maxSpendCentsPerRun: integer("max_spend_cents_per_run"),
    notifyEmailOn: text("notify_email_on", {
      enum: ["always", "failures_only", "never"],
    })
      .default("always")
      .notNull(),
    status: text("status", {
      enum: ["active", "paused", "auto_paused"],
    })
      .default("active")
      .notNull(),
    schedulerRunId: text("scheduler_run_id"),
    consecutiveFailures: integer("consecutive_failures").default(0).notNull(),
    lastRunAt: timestamp("last_run_at"),
    lastRunStatus: text("last_run_status"),
    nextRunAt: timestamp("next_run_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [
    index("automations_user_id_idx").on(table.userId),
    index("automations_status_next_run_idx").on(table.status, table.nextRunAt),
  ],
);

export type AutomationRow = typeof automations.$inferSelect;
export type NewAutomationRow = typeof automations.$inferInsert;

export const automationRuns = pgTable(
  "automation_runs",
  {
    id: text("id").primaryKey(),
    automationId: text("automation_id")
      .notNull()
      .references(() => automations.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    sessionId: text("session_id").references(() => sessions.id, {
      onDelete: "set null",
    }),
    chatId: text("chat_id").references(() => chats.id, {
      onDelete: "set null",
    }),
    workflowRunId: text("workflow_run_id"),
    triggerType: text("trigger_type", {
      enum: ["scheduled", "manual"],
    })
      .default("scheduled")
      .notNull(),
    executionMode: text("execution_mode", {
      enum: ["sandbox_free", "sandbox"],
    })
      .default("sandbox_free")
      .notNull(),
    status: text("status", {
      enum: [
        "queued",
        "running",
        "succeeded",
        "failed",
        "cancelled",
        "skipped_insufficient_credits",
      ],
    })
      .default("queued")
      .notNull(),
    summary: text("summary"),
    errorMessage: text("error_message"),
    costUsd: numeric("cost_usd", { precision: 12, scale: 6 })
      .default("0")
      .notNull(),
    inputTokens: integer("input_tokens").default(0).notNull(),
    outputTokens: integer("output_tokens").default(0).notNull(),
    durationMs: integer("duration_ms"),
    startedAt: timestamp("started_at"),
    completedAt: timestamp("completed_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    index("automation_runs_automation_created_idx").on(
      table.automationId,
      table.createdAt,
    ),
    index("automation_runs_user_created_idx").on(table.userId, table.createdAt),
    index("automation_runs_chat_id_idx").on(table.chatId),
  ],
);

export type AutomationRunRow = typeof automationRuns.$inferSelect;
export type NewAutomationRunRow = typeof automationRuns.$inferInsert;

// Dormant scheduled-occurrence preparation authority: no runtime caller and
// no effect permission. An unresolved identity prevents another preparation.
export const scheduledAutomationOccurrences = pgTable(
  "scheduled_automation_occurrences",
  {
    id: uuid("id").primaryKey(),
    automationId: text("automation_id")
      .notNull()
      .references(() => automations.id, { onDelete: "cascade" }),
    ownerId: text("owner_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    scheduledAt: timestamp("scheduled_at").notNull(),
    schedulerRunId: text("scheduler_run_id").notNull(),
    deploymentId: text("deployment_id").notNull(),
    proposedNextAt: timestamp("proposed_next_at").notNull(),
    automationRunId: text("automation_run_id")
      .references(() => automationRuns.id, { onDelete: "set null" })
      .unique(),
    sessionId: text("session_id")
      .references(() => sessions.id, { onDelete: "set null" })
      .unique(),
    chatId: text("chat_id")
      .references(() => chats.id, { onDelete: "set null" })
      .unique(),
    userMessageId: text("user_message_id")
      .references(() => chatMessages.id, { onDelete: "set null" })
      .unique(),
    taskDigest: text("task_digest").notNull(),
    messageDigest: text("message_digest").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    // Until an exact receipt/terminal-disposition authority is wired, all
    // records stay unresolved and even a later due timestamp is held.
    uniqueIndex("scheduled_occurrence_unresolved_idx").on(table.automationId),
    check(
      "scheduled_occurrence_identity_shape",
      sql`${table.proposedNextAt} > ${table.scheduledAt} and ${table.schedulerRunId} ~ '^wrun_[0-9A-HJKMNP-TV-Z]{26}$' and ${table.deploymentId} ~ '^entry-[a-f0-9]{40}$' and ${table.taskDigest} ~ '^[0-9a-f]{64}$' and ${table.messageDigest} ~ '^[0-9a-f]{64}$'`,
    ),
  ],
);

export const automationMemory = pgTable(
  "automation_memory",
  {
    id: text("id").primaryKey(),
    automationId: text("automation_id")
      .notNull()
      .references(() => automations.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    valueJson: jsonb("value_json").notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("automation_memory_auto_key_uidx").on(
      table.automationId,
      table.key,
    ),
  ],
);

export type AutomationMemoryRow = typeof automationMemory.$inferSelect;

export const repoReviewConfigs = pgTable(
  "repo_review_configs",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    repoOwner: text("repo_owner").notNull(),
    repoName: text("repo_name").notNull(),
    enabled: boolean("enabled").default(false).notNull(),
    autoReviewDrafts: boolean("auto_review_drafts").default(false).notNull(),
    triggerOnMention: boolean("trigger_on_mention").default(true).notNull(),
    runSandboxChecks: boolean("run_sandbox_checks").default(false).notNull(),
    modelId: text("model_id"),
    customRules: text("custom_rules"),
    ignorePatterns: jsonb("ignore_patterns").$type<string[]>(),
    notifyEmail: boolean("notify_email").default(true).notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("repo_review_configs_user_repo_uidx").on(
      table.userId,
      table.repoOwner,
      table.repoName,
    ),
    index("repo_review_configs_repo_enabled_idx").on(
      table.repoOwner,
      table.repoName,
      table.enabled,
    ),
  ],
);

export type RepoReviewConfigRow = typeof repoReviewConfigs.$inferSelect;
export type NewRepoReviewConfigRow = typeof repoReviewConfigs.$inferInsert;

export const prReviewRuns = pgTable(
  "pr_review_runs",
  {
    id: text("id").primaryKey(),
    configId: text("config_id").references(() => repoReviewConfigs.id, {
      onDelete: "set null",
    }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    repoOwner: text("repo_owner").notNull(),
    repoName: text("repo_name").notNull(),
    prNumber: integer("pr_number").notNull(),
    prTitle: text("pr_title"),
    prUrl: text("pr_url"),
    headSha: text("head_sha").notNull(),
    headBranch: text("head_branch"),
    baseBranch: text("base_branch"),
    triggerType: text("trigger_type", {
      enum: ["pr_opened", "pr_synchronize", "pr_mention", "manual"],
    })
      .default("pr_opened")
      .notNull(),
    sessionId: text("session_id").references(() => sessions.id, {
      onDelete: "set null",
    }),
    chatId: text("chat_id").references(() => chats.id, {
      onDelete: "set null",
    }),
    workflowRunId: text("workflow_run_id"),
    status: text("status", {
      enum: [
        "queued",
        "running",
        "completed",
        "failed",
        "cancelled",
        "skipped_insufficient_credits",
      ],
    })
      .default("queued")
      .notNull(),
    verdict: text("verdict", {
      enum: ["approve", "comment", "request_changes"],
    }),
    summary: text("summary"),
    findingsCount: integer("findings_count").default(0).notNull(),
    findings: jsonb("findings").$type<PrReviewFinding[]>(),
    githubReviewId: text("github_review_id"),
    githubCommentUrl: text("github_comment_url"),
    fixTriggeredAt: timestamp("fix_triggered_at"),
    errorMessage: text("error_message"),
    costUsd: numeric("cost_usd", { precision: 12, scale: 6 })
      .default("0")
      .notNull(),
    durationMs: integer("duration_ms"),
    startedAt: timestamp("started_at"),
    completedAt: timestamp("completed_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    index("pr_review_runs_repo_pr_created_idx").on(
      table.repoOwner,
      table.repoName,
      table.prNumber,
      table.createdAt,
    ),
    index("pr_review_runs_user_created_idx").on(table.userId, table.createdAt),
    index("pr_review_runs_chat_id_idx").on(table.chatId),
  ],
);

export type PrReviewRunRow = typeof prReviewRuns.$inferSelect;
export type NewPrReviewRunRow = typeof prReviewRuns.$inferInsert;

/** Durable unpaid webhook intent. A unique active scope claim prevents two
 * different heads from launching concurrently even if a row lease expires. */
export const automaticPrReviewRequests = pgTable(
  "automatic_pr_review_requests",
  {
    id: text("id").primaryKey(),
    scopeKey: text("scope_key").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    payload: jsonb("payload").$type<AutomaticReviewRequest>().notNull(),
    state: text("state", {
      enum: ["pending", "claimed", "starting", "consumed", "discarded"],
    })
      .default("pending")
      .notNull(),
    claimToken: text("claim_token"),
    hookToken: text("hook_token"),
    reviewRunId: text("review_run_id").references(() => prReviewRuns.id, {
      onDelete: "set null",
    }),
    reason: text("reason"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [
    index("automatic_pr_review_pending_idx").on(
      table.scopeKey,
      table.state,
      table.createdAt,
    ),
    uniqueIndex("automatic_pr_review_one_launch_idx")
      .on(table.scopeKey)
      .where(sql`${table.state} in ('claimed','starting')`),
  ],
);
export type AutomaticPrReviewRequestRow =
  typeof automaticPrReviewRequests.$inferSelect;

// Short-lived per-PR posting leases that serialize bot review posting across
// concurrent webhook deliveries. Matches migration 0095_review_post_leases.sql.
export const reviewPostLeases = pgTable("review_post_leases", {
  key: text("key").primaryKey(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  owner: text("owner").notNull(),
});

// One non-replayable image dispatch per stable workflow/tool identity.
// A claimed operation can be ambiguous; never clear it to issue a second
// provider call. A settled row is atomic with the exact usage debit.
export const imageGenerationAttempts = pgTable(
  "image_generation_attempts",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    sessionId: text("session_id").notNull(),
    chatId: text("chat_id").notNull(),
    workflowRunId: text("workflow_run_id").notNull(),
    messageId: text("message_id").notNull(),
    modelId: text("model_id").notNull(),
    provider: text("provider").notNull(),
    priceMicros: integer("price_micros").notNull(),
    status: text("status", {
      enum: ["claimed", "unknown", "verified", "settled", "refused"],
    }).notNull(),
    gatewayReceiptId: text("gateway_receipt_id"),
    refusalQuote: jsonb("refusal_quote").$type<{
      gatewayAuthority: string;
      size: string;
      quality: string;
      version: string;
    }>(),
    artifactKey: text("artifact_key"),
    artifactSha256: text("artifact_sha256"),
    artifactBytes: integer("artifact_bytes"),
    artifactVerifiedAt: timestamp("artifact_verified_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    settledAt: timestamp("settled_at"),
  },
  (t) => [
    index("image_attempts_owner_status_idx").on(t.userId, t.status),
    index("image_attempts_run_idx").on(t.workflowRunId, t.messageId),
    uniqueIndex("image_attempts_gateway_receipt_unique").on(t.gatewayReceiptId),
    check("image_attempts_positive_price", sql`${t.priceMicros} > 0`),
    check(
      "image_attempts_artifact_shape",
      sql`(
      (${t.artifactKey} IS NULL AND ${t.artifactSha256} IS NULL AND ${t.artifactBytes} IS NULL AND ${t.artifactVerifiedAt} IS NULL) OR
      (${t.status} IN ('verified','settled') AND ${t.artifactKey} IS NOT NULL AND ${t.artifactSha256} IS NOT NULL AND ${t.artifactBytes} IS NOT NULL AND ${t.artifactBytes} > 0 AND ${t.artifactBytes} <= 16777216)
    )`,
    ),
    check(
      "image_attempts_state_shape",
      sql`(
      (${t.status} IN ('claimed','unknown') AND ${t.gatewayReceiptId} IS NULL AND ${t.settledAt} IS NULL) OR
      (${t.status} = 'verified' AND ${t.gatewayReceiptId} IS NOT NULL AND ${t.settledAt} IS NULL) OR
      (${t.status} = 'refused' AND ${t.gatewayReceiptId} IS NOT NULL AND ${t.settledAt} IS NOT NULL AND ${t.refusalQuote} IS NOT NULL AND ${t.artifactKey} IS NULL) OR
      (${t.status} = 'settled' AND ${t.gatewayReceiptId} IS NOT NULL AND ${t.settledAt} IS NOT NULL AND ${t.artifactKey} IS NOT NULL AND ${t.artifactSha256} IS NOT NULL AND ${t.artifactBytes} IS NOT NULL AND ${t.artifactVerifiedAt} IS NOT NULL)
    )`,
    ),
  ],
);

// Image policy is independent of the language catalog and billing tiers.
// Version is an optimistic compare-and-swap revision, not policy schema version.
export const imageModelPolicies = pgTable(
  "image_model_policies",
  {
    id: text("id").primaryKey(),
    revision: integer("revision").notNull(),
    policy: jsonb("policy").$type<unknown>().notNull(),
    updatedBy: text("updated_by").references(() => users.id, {
      onDelete: "set null",
    }),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => [
    check("image_model_policy_singleton", sql`${t.id} = 'singleton'`),
    check("image_model_policy_revision", sql`${t.revision} > 0`),
    check(
      "image_model_policy_object",
      sql`jsonb_typeof(${t.policy}) = 'object'`,
    ),
  ],
);

export const userImageModelPreferences = pgTable(
  "user_image_model_preferences",
  {
    userId: text("user_id")
      .primaryKey()
      .references(() => users.id, { onDelete: "cascade" }),
    modelId: text("model_id"),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (t) => [
    check(
      "user_image_preference_model_shape",
      sql`(${t.modelId} IS NULL OR ${t.modelId} ~ '^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,127}$')`,
    ),
  ],
);

// Shared account credit holds foundation, deliberately not activated by any
// runtime producer. Owner + lot identity remain immutable for exact settlement.
export const creditOperationHolds = pgTable(
  "credit_operation_holds",
  {
    id: text("id").primaryKey(),
    owner: text("owner")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    attempt: text("attempt").notNull(),
    producer: text("producer", {
      enum: ["language", "image", "sandbox", "compaction", "other"],
    }).notNull(),
    model: text("model").notNull(),
    tariff: text("tariff").notNull(),
    maximumMicros: integer("maximum_micros").notNull(),
    state: text("state", {
      enum: [
        "held",
        "dispatched",
        "unknown",
        "settled",
        "blocked",
        "cancelled",
      ],
    }).notNull(),
    receiptKey: text("receipt_key"),
    receiptDigest: text("receipt_digest"),
    billedMicros: integer("billed_micros"),
    chargedCents: integer("charged_cents"),
    balanceAfter: integer("balance_after"),
    blockedReason: text("blocked_reason"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
    dispatchedAt: timestamp("dispatched_at"),
    receiptRecordedAt: timestamp("receipt_recorded_at"),
    settledAt: timestamp("settled_at"),
  },
  (t) => [
    uniqueIndex("credit_operation_holds_owner_attempt_idx").on(
      t.owner,
      t.attempt,
    ),
    uniqueIndex("credit_operation_holds_id_owner_idx").on(t.id, t.owner),
    uniqueIndex("credit_operation_holds_receipt_key_idx").on(t.receiptKey),
    index("credit_operation_holds_owner_state_idx").on(t.owner, t.state),
    check("credit_operation_holds_max_positive", sql`${t.maximumMicros}>0`),
    check(
      "credit_operation_holds_identity_shape",
      sql`${t.id} ~ '^[a-f0-9]{64}$' AND ${t.tariff} ~ '^[a-f0-9]{64}$' AND length(${t.attempt}) BETWEEN 1 AND 192 AND length(${t.model}) BETWEEN 1 AND 192 AND ${t.producer} IN ('language','image','sandbox','compaction','other')`,
    ),
    check(
      "credit_operation_holds_dispatch_shape",
      sql`((${t.state} IN ('held','cancelled') AND ${t.dispatchedAt} IS NULL) OR (${t.state} IN ('dispatched','unknown','settled','blocked') AND ${t.dispatchedAt} IS NOT NULL))`,
    ),
    check(
      "credit_operation_holds_receipt_shape",
      sql`((${t.state} IN ('settled','blocked') AND ${t.receiptKey} IS NOT NULL AND ${t.receiptKey} ~ '^[a-f0-9]{64}$' AND ${t.receiptDigest} IS NOT NULL AND ${t.receiptDigest} ~ '^[a-f0-9]{64}$' AND ${t.billedMicros} IS NOT NULL AND ${t.billedMicros}>=0 AND ${t.receiptRecordedAt} IS NOT NULL) OR (${t.state} NOT IN ('settled','blocked') AND ${t.receiptKey} IS NULL AND ${t.receiptDigest} IS NULL AND ${t.billedMicros} IS NULL AND ${t.receiptRecordedAt} IS NULL))`,
    ),
    check(
      "credit_operation_holds_terminal_shape",
      sql`((${t.state}='settled' AND ${t.chargedCents} IS NOT NULL AND ${t.chargedCents}>=0 AND ${t.balanceAfter} IS NOT NULL AND ${t.billedMicros}<=${t.maximumMicros} AND ${t.settledAt} IS NOT NULL AND ${t.blockedReason} IS NULL) OR (${t.state}='blocked' AND ${t.chargedCents} IS NULL AND ${t.balanceAfter} IS NULL AND ${t.settledAt} IS NULL AND ${t.blockedReason} IS NOT NULL) OR (${t.state} NOT IN ('settled','blocked') AND ${t.chargedCents} IS NULL AND ${t.balanceAfter} IS NULL AND ${t.settledAt} IS NULL AND ${t.blockedReason} IS NULL))`,
    ),
  ],
);

export const creditOperationHoldLots = pgTable(
  "credit_operation_hold_lots",
  {
    holdId: text("hold_id").notNull(),
    owner: text("owner").notNull(),
    lotId: text("lot_id").notNull(),
    sequence: integer("sequence").notNull(),
    reservedCents: integer("reserved_cents").notNull(),
    expiresAt: timestamp("expires_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.holdId, t.sequence] }),
    uniqueIndex("credit_operation_hold_lots_identity_idx").on(
      t.holdId,
      t.lotId,
    ),
    index("credit_operation_hold_lots_owner_lot_idx").on(t.owner, t.lotId),
    foreignKey({
      columns: [t.holdId, t.owner],
      foreignColumns: [creditOperationHolds.id, creditOperationHolds.owner],
      name: "credit_operation_hold_lots_hold_owner_fk",
    }).onDelete("cascade"),
    // Never redirect an allocation to another user's lot or silently delete
    // original attribution. Owner deletion cascades through its hold rows.
    foreignKey({
      columns: [t.lotId, t.owner],
      foreignColumns: [creditLots.id, creditLots.userId],
      name: "credit_operation_hold_lots_lot_owner_fk",
    }),
    check(
      "credit_operation_hold_lots_positive",
      sql`${t.sequence}>=0 AND ${t.sequence}<256 AND ${t.reservedCents}>0`,
    ),
  ],
);
