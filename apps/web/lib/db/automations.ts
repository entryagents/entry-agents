import { and, desc, eq, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { classifyReviewDispatchRows } from "@/lib/github/review-config-identity";
import { db } from "./client";
import {
  AUTOMATIC_REVIEW_BILLING_RETRY_REASON,
  AUTOMATIC_REVIEW_STALE_RETRY_REASON,
} from "@/lib/review/automatic-request";
import { managedFeatureCandidateFilter } from "./managed-feature-candidate-filter";
import {
  automationMemory,
  automationRuns,
  automations,
  prReviewRuns,
  repoReviewConfigs,
  reviewPostLeases,
  chats,
  sessions,
  users,
  type AutomationMemoryRow,
  type AutomationRow,
  type AutomationRunRow,
  type NewAutomationRow,
  type NewAutomationRunRow,
  type NewPrReviewRunRow,
  type NewRepoReviewConfigRow,
  type PrReviewFinding,
  type PrReviewRunRow,
  type RepoReviewConfigRow,
} from "./schema";

import {
  encodeReviewHistoryCursor,
  type LinkedPrReview,
  type ReviewHistoryCursor,
  type ReviewHistoryPage,
} from "@/lib/github/review-history";

export const AUTOMATION_AUTO_PAUSE_FAILURE_THRESHOLD = 3;

export async function createAutomation(
  data: Omit<NewAutomationRow, "id" | "createdAt" | "updatedAt">,
): Promise<AutomationRow> {
  const [row] = await db
    .insert(automations)
    .values({
      id: `auto_${nanoid(12)}`,
      ...data,
    })
    .returning();
  if (!row) throw new Error("Failed to create automation");
  return row;
}

export async function getAutomationById(
  id: string,
): Promise<AutomationRow | undefined> {
  return db.query.automations.findFirst({
    where: eq(automations.id, id),
  });
}

export async function listAutomationsByUserId(
  userId: string,
): Promise<AutomationRow[]> {
  return db.query.automations.findMany({
    where: eq(automations.userId, userId),
    orderBy: [desc(automations.createdAt)],
  });
}

export async function updateAutomation(
  id: string,
  data: Partial<Omit<NewAutomationRow, "id" | "userId" | "createdAt">>,
): Promise<AutomationRow | undefined> {
  const [row] = await db
    .update(automations)
    .set({
      ...data,
      updatedAt: new Date(),
    })
    .where(eq(automations.id, id))
    .returning();
  return row;
}

/** Deliberate user schedule/status edits must not overwrite a newly claimed due time. */
export async function updateAutomationBySchedulerRevision(
  existing: AutomationRow,
  data: Partial<Omit<NewAutomationRow, "id" | "userId" | "createdAt">>,
): Promise<AutomationRow | undefined> {
  const [row] = await db
    .update(automations)
    .set({ ...data, updatedAt: new Date() })
    .where(
      and(
        eq(automations.id, existing.id),
        eq(automations.userId, existing.userId),
        eq(automations.status, existing.status),
        // Postgres defaults may have sub-millisecond precision that JS Dates
        // cannot retain. Compare the observable revision and exact schedule.
        sql`date_trunc('milliseconds', ${automations.updatedAt}) = ${existing.updatedAt.toISOString()}::timestamp`,
        eq(automations.scheduleType, existing.scheduleType),
        eq(automations.scheduleConfig, existing.scheduleConfig),
        eq(automations.timezone, existing.timezone),
        existing.schedulerRunId === null
          ? isNull(automations.schedulerRunId)
          : eq(automations.schedulerRunId, existing.schedulerRunId),
        existing.nextRunAt === null
          ? isNull(automations.nextRunAt)
          : eq(automations.nextRunAt, existing.nextRunAt),
      ),
    )
    .returning();
  return row;
}

/** Atomic active scheduler generation + observed due-time update. */
export async function compareAndSetAutomationScheduler(
  id: string,
  expected: Pick<AutomationRow, "schedulerRunId" | "nextRunAt">,
  patch: Partial<Pick<AutomationRow, "schedulerRunId" | "nextRunAt">>,
): Promise<AutomationRow | undefined> {
  const [row] = await db
    .update(automations)
    .set({ ...patch, updatedAt: new Date() })
    .where(
      and(
        eq(automations.id, id),
        eq(automations.status, "active"),
        expected.schedulerRunId === null
          ? isNull(automations.schedulerRunId)
          : eq(automations.schedulerRunId, expected.schedulerRunId),
        expected.nextRunAt === null
          ? isNull(automations.nextRunAt)
          : eq(automations.nextRunAt, expected.nextRunAt),
      ),
    )
    .returning();
  return row;
}

/** Destructive deletion only when paused, owned and with no live run. */
export async function deleteInactiveAutomation(params: {
  id: string;
  userId: string;
  confirmedName: string;
}): Promise<boolean> {
  const [deleted] = await db
    .delete(automations)
    .where(
      and(
        eq(automations.id, params.id),
        eq(automations.userId, params.userId),
        eq(automations.name, params.confirmedName),
        ne(automations.status, "active"),
        sql`not exists (select 1 from ${automationRuns} where ${automationRuns.automationId} = ${automations.id} and ${automationRuns.status} in ('queued', 'running'))`,
      ),
    )
    .returning({ id: automations.id });
  return Boolean(deleted);
}

export async function listOverdueActiveAutomations(
  overdueMinutes = 10,
): Promise<AutomationRow[]> {
  const cutoff = new Date(Date.now() - overdueMinutes * 60_000);
  const rows = await db
    .select({ automation: automations })
    .from(automations)
    .innerJoin(users, eq(users.id, automations.userId))
    .where(
      and(
        eq(automations.status, "active"),
        lt(automations.nextRunAt, cutoff),
        managedFeatureCandidateFilter("automations"),
      ),
    )
    .limit(50);
  return rows.map((row) => row.automation);
}

// --- Automation Runs ---

export async function createAutomationRun(
  data: Omit<NewAutomationRunRow, "id" | "createdAt">,
): Promise<AutomationRunRow> {
  const [row] = await db
    .insert(automationRuns)
    .values({
      id: `arun_${nanoid(12)}`,
      ...data,
    })
    .returning();
  if (!row) throw new Error("Failed to create automation run");
  return row;
}

export async function getAutomationRunById(
  runId: string,
): Promise<AutomationRunRow | undefined> {
  return db.query.automationRuns.findFirst({
    where: eq(automationRuns.id, runId),
  });
}

export async function getAutomationRunByChatId(
  chatId: string,
): Promise<AutomationRunRow | undefined> {
  return db.query.automationRuns.findFirst({
    where: eq(automationRuns.chatId, chatId),
  });
}

export async function listAutomationRuns(
  automationId: string,
  limit = 30,
): Promise<AutomationRunRow[]> {
  return db.query.automationRuns.findMany({
    where: eq(automationRuns.automationId, automationId),
    orderBy: [desc(automationRuns.createdAt)],
    limit,
  });
}

export async function listRecentAutomationRunsByUser(
  userId: string,
  limit = 40,
): Promise<AutomationRunRow[]> {
  return db.query.automationRuns.findMany({
    where: eq(automationRuns.userId, userId),
    orderBy: [desc(automationRuns.createdAt)],
    limit,
  });
}

export async function updateAutomationRun(
  runId: string,
  data: Partial<
    Omit<NewAutomationRunRow, "id" | "automationId" | "userId" | "createdAt">
  >,
): Promise<AutomationRunRow | undefined> {
  const [row] = await db
    .update(automationRuns)
    .set(data)
    .where(
      and(
        eq(automationRuns.id, runId),
        inArray(automationRuns.status, ["queued", "running"]),
      ),
    )
    .returning();
  return row;
}

export async function finalizeAutomationRunRecord(params: {
  runId: string;
  automationId: string;
  status: "succeeded" | "failed" | "cancelled" | "skipped_insufficient_credits";
  summary?: string | null;
  errorMessage?: string | null;
  costUsd?: number;
  inputTokens?: number;
  outputTokens?: number;
  durationMs?: number;
}): Promise<{
  run: AutomationRunRow | undefined;
  autoPaused: boolean;
  consecutiveFailures: number;
}> {
  return db.transaction(async (tx) => {
    // Lock the parent first to serialize distinct runs of the same
    // automation and use the same locking order as parent deletion.
    const [existing] = await tx
      .select()
      .from(automations)
      .where(eq(automations.id, params.automationId))
      .for("update");
    if (!existing)
      return { run: undefined, autoPaused: false, consecutiveFailures: 0 };
    const completedAt = new Date();
    const [run] = await tx
      .update(automationRuns)
      .set({
        status: params.status,
        ...(params.summary !== undefined ? { summary: params.summary } : {}),
        ...(params.errorMessage !== undefined
          ? { errorMessage: params.errorMessage }
          : {}),
        ...(params.costUsd !== undefined
          ? { costUsd: params.costUsd.toFixed(6) }
          : {}),
        ...(params.inputTokens !== undefined
          ? { inputTokens: params.inputTokens }
          : {}),
        ...(params.outputTokens !== undefined
          ? { outputTokens: params.outputTokens }
          : {}),
        ...(params.durationMs !== undefined
          ? { durationMs: params.durationMs }
          : {}),
        completedAt,
      })
      .where(
        and(
          eq(automationRuns.id, params.runId),
          eq(automationRuns.automationId, params.automationId),
          inArray(automationRuns.status, ["queued", "running"]),
        ),
      )
      .returning();

    if (!run)
      return { run: undefined, autoPaused: false, consecutiveFailures: 0 };

    let nextFailures = existing.consecutiveFailures;
    let nextStatus = existing.status;
    let autoPaused = false;

    if (params.status === "succeeded") {
      nextFailures = 0;
    } else if (
      params.status === "failed" ||
      params.status === "skipped_insufficient_credits"
    ) {
      nextFailures = existing.consecutiveFailures + 1;
      if (
        nextFailures >= AUTOMATION_AUTO_PAUSE_FAILURE_THRESHOLD &&
        existing.status === "active"
      ) {
        nextStatus = "auto_paused";
        autoPaused = true;
      }
    }

    await tx
      .update(automations)
      .set({
        consecutiveFailures: nextFailures,
        status: nextStatus,
        lastRunAt: completedAt,
        lastRunStatus: params.status,
        updatedAt: completedAt,
      })
      .where(eq(automations.id, params.automationId));

    return { run, autoPaused, consecutiveFailures: nextFailures };
  });
}

// --- Automation Memory KV ---

export async function getAutomationMemoryEntry(
  automationId: string,
  key: string,
): Promise<AutomationMemoryRow | undefined> {
  return db.query.automationMemory.findFirst({
    where: and(
      eq(automationMemory.automationId, automationId),
      eq(automationMemory.key, key),
    ),
  });
}

export async function setAutomationMemoryEntry(
  automationId: string,
  key: string,
  valueJson: unknown,
): Promise<AutomationMemoryRow> {
  const now = new Date();
  const [row] = await db
    .insert(automationMemory)
    .values({
      id: `amem_${nanoid(12)}`,
      automationId,
      key,
      valueJson,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [automationMemory.automationId, automationMemory.key],
      set: {
        valueJson,
        updatedAt: now,
      },
    })
    .returning();
  if (!row) throw new Error("Failed to upsert automation memory");
  return row;
}

export async function deleteAutomationMemoryEntry(
  automationId: string,
  key: string,
): Promise<void> {
  await db
    .delete(automationMemory)
    .where(
      and(
        eq(automationMemory.automationId, automationId),
        eq(automationMemory.key, key),
      ),
    );
}

export async function listAutomationMemoryKeys(
  automationId: string,
): Promise<Array<{ key: string; updatedAt: Date }>> {
  return db
    .select({
      key: automationMemory.key,
      updatedAt: automationMemory.updatedAt,
    })
    .from(automationMemory)
    .where(eq(automationMemory.automationId, automationId))
    .orderBy(desc(automationMemory.updatedAt));
}

// --- Repo PR Review Configs ---

export async function getRepoReviewConfig(
  userId: string,
  repoOwner: string,
  repoName: string,
): Promise<RepoReviewConfigRow | undefined> {
  return db.query.repoReviewConfigs.findFirst({
    where: and(
      eq(repoReviewConfigs.userId, userId),
      eq(repoReviewConfigs.repoOwner, repoOwner),
      eq(repoReviewConfigs.repoName, repoName),
    ),
  });
}

/** A case alias is not a current webhook config. Detect only same-user,
 * same normalized repository path; never inspect or copy former-owner rows. */
export async function hasRepoReviewConfigCaseAlias(
  userId: string,
  repoOwner: string,
  repoName: string,
): Promise<boolean> {
  const alias = await db.query.repoReviewConfigs.findFirst({
    columns: { id: true },
    where: and(
      eq(repoReviewConfigs.userId, userId),
      sql`lower(${repoReviewConfigs.repoOwner}) = ${repoOwner.toLowerCase()}`,
      sql`lower(${repoReviewConfigs.repoName}) = ${repoName.toLowerCase()}`,
      or(
        ne(repoReviewConfigs.repoOwner, repoOwner),
        ne(repoReviewConfigs.repoName, repoName),
      ),
    ),
  });
  return Boolean(alias);
}

export async function listEnabledRepoReviewConfigs(
  repoOwner: string,
  repoName: string,
): Promise<RepoReviewConfigRow[]> {
  return db.query.repoReviewConfigs.findMany({
    where: and(
      eq(repoReviewConfigs.repoOwner, repoOwner),
      eq(repoReviewConfigs.repoName, repoName),
      eq(repoReviewConfigs.enabled, true),
    ),
  });
}

/** Dispatch policy: case aliases are unresolved evidence, never eligible
 * paid configs. Read aliases and exact rows in one snapshot. */
export async function getRepoReviewDispatchPolicy(
  repoOwner: string,
  repoName: string,
): Promise<{ configs: RepoReviewConfigRow[]; caseAlias: boolean }> {
  const rows = await db.query.repoReviewConfigs.findMany({
    where: and(
      sql`lower(${repoReviewConfigs.repoOwner}) = ${repoOwner.toLowerCase()}`,
      sql`lower(${repoReviewConfigs.repoName}) = ${repoName.toLowerCase()}`,
    ),
  });
  return classifyReviewDispatchRows(rows, repoOwner, repoName);
}

export async function listRepoReviewConfigsByRepo(
  repoOwner: string,
  repoName: string,
): Promise<RepoReviewConfigRow[]> {
  return db.query.repoReviewConfigs.findMany({
    where: and(
      eq(repoReviewConfigs.repoOwner, repoOwner),
      eq(repoReviewConfigs.repoName, repoName),
    ),
  });
}

export async function upsertRepoReviewConfig(
  data: Omit<NewRepoReviewConfigRow, "id" | "createdAt" | "updatedAt">,
): Promise<RepoReviewConfigRow> {
  const now = new Date();
  const [row] = await db
    .insert(repoReviewConfigs)
    .values({
      id: `rrev_${nanoid(12)}`,
      ...data,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [
        repoReviewConfigs.userId,
        repoReviewConfigs.repoOwner,
        repoReviewConfigs.repoName,
      ],
      set: {
        enabled: data.enabled,
        autoReviewDrafts: data.autoReviewDrafts,
        triggerOnMention: data.triggerOnMention,
        runSandboxChecks: data.runSandboxChecks,
        modelId: data.modelId ?? null,
        customRules: data.customRules ?? null,
        ignorePatterns: data.ignorePatterns ?? null,
        notifyEmail: data.notifyEmail,
        updatedAt: now,
      },
    })
    .returning();
  if (!row) throw new Error("Failed to upsert repo review config");
  return row;
}

// --- PR Review Runs ---

export async function createPrReviewRun(
  data: Omit<NewPrReviewRunRow, "id" | "createdAt">,
): Promise<PrReviewRunRow> {
  const [row] = await db
    .insert(prReviewRuns)
    .values({
      id: `prev_${nanoid(12)}`,
      ...data,
    })
    .returning();
  if (!row) throw new Error("Failed to create PR review run");
  return row;
}

export async function getPrReviewRunById(
  id: string,
): Promise<PrReviewRunRow | undefined> {
  return db.query.prReviewRuns.findFirst({
    where: eq(prReviewRuns.id, id),
  });
}

export async function getPrReviewRunByChatId(
  chatId: string,
): Promise<PrReviewRunRow | undefined> {
  return db.query.prReviewRuns.findFirst({
    where: eq(prReviewRuns.chatId, chatId),
  });
}

type PrReviewScope = {
  userId: string;
  repoOwner: string;
  repoName: string;
  prNumber: number;
};

function prReviewScopeWhere(params: PrReviewScope) {
  return and(
    eq(prReviewRuns.userId, params.userId),
    sql`lower(${prReviewRuns.repoOwner}) = ${params.repoOwner.toLowerCase()}`,
    sql`lower(${prReviewRuns.repoName}) = ${params.repoName.toLowerCase()}`,
    eq(prReviewRuns.prNumber, params.prNumber),
  );
}

/** Serialize automatic review admission (not publication) for a payer + PR.
 * No new schema: dedicated key namespace in the existing row lease table. */
export async function claimAutomaticPrReviewAdmission(
  params: PrReviewScope,
): Promise<(() => Promise<void>) | null> {
  const key = `pr-review-admission:${params.userId}:${params.repoOwner.toLowerCase()}/${params.repoName.toLowerCase()}#${params.prNumber}`;
  const owner = crypto.randomUUID();
  const [claimed] = await db
    .insert(reviewPostLeases)
    .values({
      key,
      owner,
      expiresAt: sql`now() + interval '180 seconds'`,
    })
    .onConflictDoUpdate({
      target: reviewPostLeases.key,
      set: { owner, expiresAt: sql`now() + interval '180 seconds'` },
      setWhere: sql`${reviewPostLeases.expiresAt} < now()`,
    })
    .returning({ owner: reviewPostLeases.owner });
  if (!claimed) return null;
  return async () => {
    await db
      .delete(reviewPostLeases)
      .where(
        and(eq(reviewPostLeases.key, key), eq(reviewPostLeases.owner, owner)),
      );
  };
}

export async function findActivePrReviewRunForPr(
  params: PrReviewScope,
): Promise<PrReviewRunRow | undefined> {
  return db.query.prReviewRuns.findFirst({
    where: and(
      prReviewScopeWhere(params),
      inArray(prReviewRuns.status, ["queued", "running"]),
      ne(prReviewRuns.headSha, "issue"),
    ),
    orderBy: [desc(prReviewRuns.createdAt)],
  });
}

export const DEFERRED_PR_REVIEW_REASON =
  "Automatic review deferred because another review for this PR is still running. No new model or sandbox run started. Review the latest commit after the existing run finishes.";

export async function findDeferredPrReviewRunForSha(
  params: PrReviewScope & { headSha: string },
): Promise<PrReviewRunRow | undefined> {
  return db.query.prReviewRuns.findFirst({
    where: and(
      prReviewScopeWhere(params),
      eq(prReviewRuns.headSha, params.headSha),
      eq(prReviewRuns.status, "cancelled"),
      eq(prReviewRuns.errorMessage, DEFERRED_PR_REVIEW_REASON),
    ),
    orderBy: [desc(prReviewRuns.createdAt)],
  });
}

export async function findExistingPrReviewRunForSha(params: {
  userId: string;
  repoOwner: string;
  repoName: string;
  prNumber: number;
  headSha: string;
}): Promise<PrReviewRunRow | undefined> {
  return db.query.prReviewRuns.findFirst({
    where: and(
      prReviewScopeWhere(params),
      eq(prReviewRuns.headSha, params.headSha),
      // A credit-gated receipt never started a paid attempt. A top-up
      // must be able to admit its exact head once.
      ne(prReviewRuns.status, "skipped_insufficient_credits"),
      or(
        and(
          ne(prReviewRuns.status, "failed"),
          ne(prReviewRuns.status, "cancelled"),
        ),
        and(
          inArray(prReviewRuns.triggerType, ["pr_opened", "pr_synchronize"]),
          sql`${prReviewRuns.errorMessage} IS DISTINCT FROM ${DEFERRED_PR_REVIEW_REASON}`,
          sql`${prReviewRuns.errorMessage} IS DISTINCT FROM ${AUTOMATIC_REVIEW_BILLING_RETRY_REASON}`,
          sql`${prReviewRuns.errorMessage} IS DISTINCT FROM ${AUTOMATIC_REVIEW_STALE_RETRY_REASON}`,
        ),
      ),
    ),
  });
}

export async function listPrReviewRunsForRepo(params: {
  userId: string;
  repoOwner: string;
  repoName: string;
  limit?: number;
}): Promise<PrReviewRunRow[]> {
  return db.query.prReviewRuns.findMany({
    where: and(
      eq(prReviewRuns.userId, params.userId),
      eq(prReviewRuns.repoOwner, params.repoOwner),
      eq(prReviewRuns.repoName, params.repoName),
    ),
    orderBy: [desc(prReviewRuns.createdAt)],
    limit: params.limit ?? 30,
  });
}

/** Review runs, not mutable sandbox/session PR metadata, own this
 * association. Archived workspaces are valid history. Match both owner and
 * exact chat/session relation before returning any chat identifier. */
export async function listPrReviewHistoryForRepo(params: {
  userId: string;
  repoOwner: string;
  repoName: string;
  prNumber?: number | null;
  cursor?: ReviewHistoryCursor | null;
  limit: number;
}): Promise<ReviewHistoryPage> {
  // Postgres timestamps have sub-millisecond precision; JavaScript Date
  // cursors don't. Sort and compare at the same millisecond precision + id.
  const cursorTime = sql<Date>`date_trunc('milliseconds', ${prReviewRuns.createdAt})`;
  const rows = await db
    .select({
      run: prReviewRuns,
      linkedChatId: chats.id,
      linkedChatTitle: chats.title,
      linkedChatStatus: chats.status,
      linkedSessionId: sessions.id,
      linkedSessionStatus: sessions.status,
    })
    .from(prReviewRuns)
    .leftJoin(
      chats,
      and(
        eq(chats.id, prReviewRuns.chatId),
        eq(chats.sessionId, prReviewRuns.sessionId),
      ),
    )
    .leftJoin(
      sessions,
      and(
        eq(sessions.id, chats.sessionId),
        eq(sessions.userId, prReviewRuns.userId),
      ),
    )
    .where(
      and(
        eq(prReviewRuns.userId, params.userId),
        sql`lower(${prReviewRuns.repoOwner}) = ${params.repoOwner.toLowerCase()}`,
        sql`lower(${prReviewRuns.repoName}) = ${params.repoName.toLowerCase()}`,
        params.prNumber
          ? eq(prReviewRuns.prNumber, params.prNumber)
          : undefined,
        params.cursor
          ? or(
              sql`${cursorTime} < ${params.cursor.createdAt}::timestamp`,
              and(
                sql`${cursorTime} = ${params.cursor.createdAt}::timestamp`,
                lt(prReviewRuns.id, params.cursor.id),
              ),
            )
          : undefined,
      ),
    )
    .orderBy(desc(cursorTime), desc(prReviewRuns.id))
    .limit(params.limit + 1);

  const selected = rows.slice(0, params.limit);
  const runs = selected.map((row) => {
    const run = row.run;
    return {
      ...run,
      chatId: row.linkedSessionId ? row.linkedChatId : null,
      chatTitle: row.linkedSessionId ? row.linkedChatTitle : null,
      chatStatus: row.linkedSessionId ? row.linkedChatStatus : null,
      sessionId: row.linkedSessionId,
      sessionStatus: row.linkedSessionStatus,
      createdAt: run.createdAt.toISOString(),
      startedAt: run.startedAt?.toISOString() ?? null,
      completedAt: run.completedAt?.toISOString() ?? null,
      fixTriggeredAt: run.fixTriggeredAt?.toISOString() ?? null,
    };
  });
  const last = runs.at(-1);
  return {
    runs,
    nextCursor:
      rows.length > params.limit && last
        ? encodeReviewHistoryCursor({ createdAt: last.createdAt, id: last.id })
        : null,
  };
}

/** One latest linked review per PR, with no reliance on sessions.pr_number
 * or active/archived status. DISTINCT ON limits rows before transport. */
export async function listLatestLinkedReviewsForRepo(params: {
  userId: string;
  repoOwner: string;
  repoName: string;
}): Promise<Map<number, LinkedPrReview>> {
  const rows = await db
    .selectDistinctOn([prReviewRuns.prNumber], {
      prNumber: prReviewRuns.prNumber,
      runId: prReviewRuns.id,
      chatId: chats.id,
      status: prReviewRuns.status,
      headSha: prReviewRuns.headSha,
      createdAt: prReviewRuns.createdAt,
    })
    .from(prReviewRuns)
    .innerJoin(
      chats,
      and(
        eq(chats.id, prReviewRuns.chatId),
        eq(chats.sessionId, prReviewRuns.sessionId),
      ),
    )
    .innerJoin(
      sessions,
      and(
        eq(sessions.id, chats.sessionId),
        eq(sessions.userId, prReviewRuns.userId),
      ),
    )
    .where(
      and(
        eq(prReviewRuns.userId, params.userId),
        sql`lower(${prReviewRuns.repoOwner}) = ${params.repoOwner.toLowerCase()}`,
        sql`lower(${prReviewRuns.repoName}) = ${params.repoName.toLowerCase()}`,
        ne(prReviewRuns.headSha, "issue"),
      ),
    )
    .orderBy(
      prReviewRuns.prNumber,
      desc(prReviewRuns.createdAt),
      desc(prReviewRuns.id),
    );

  return new Map(
    rows.map((row) => [
      row.prNumber,
      {
        runId: row.runId,
        chatId: row.chatId,
        status: row.status,
        headSha: row.headSha,
        createdAt: row.createdAt.toISOString(),
      },
    ]),
  );
}

export async function updatePrReviewRun(
  runId: string,
  data: Partial<Omit<NewPrReviewRunRow, "id" | "userId" | "createdAt">>,
  onlyIfActive = false,
): Promise<PrReviewRunRow | undefined> {
  const [row] = await db
    .update(prReviewRuns)
    .set(data)
    .where(
      and(
        eq(prReviewRuns.id, runId),
        onlyIfActive
          ? inArray(prReviewRuns.status, ["queued", "running"])
          : undefined,
      ),
    )
    .returning();
  return row;
}

export async function finalizePrReviewRunRecord(params: {
  runId: string;
  onlyIfActive?: boolean;
  status: "completed" | "failed" | "cancelled" | "skipped_insufficient_credits";
  verdict?: "approve" | "comment" | "request_changes" | null;
  summary?: string | null;
  findings?: PrReviewFinding[] | null;
  githubReviewId?: string | null;
  githubCommentUrl?: string | null;
  errorMessage?: string | null;
  costUsd?: number;
  durationMs?: number;
}): Promise<PrReviewRunRow | undefined> {
  const [row] = await db
    .update(prReviewRuns)
    .set({
      status: params.status,
      ...(params.verdict !== undefined ? { verdict: params.verdict } : {}),
      ...(params.summary !== undefined ? { summary: params.summary } : {}),
      ...(params.findings !== undefined
        ? {
            findings: params.findings,
            findingsCount: params.findings?.length ?? 0,
          }
        : {}),
      ...(params.githubReviewId !== undefined
        ? { githubReviewId: params.githubReviewId }
        : {}),
      ...(params.githubCommentUrl !== undefined
        ? { githubCommentUrl: params.githubCommentUrl }
        : {}),
      ...(params.errorMessage !== undefined
        ? { errorMessage: params.errorMessage }
        : {}),
      ...(params.costUsd !== undefined
        ? { costUsd: params.costUsd.toFixed(6) }
        : {}),
      ...(params.durationMs !== undefined
        ? { durationMs: params.durationMs }
        : {}),
      completedAt: new Date(),
    })
    .where(
      and(
        eq(prReviewRuns.id, params.runId),
        params.onlyIfActive
          ? inArray(prReviewRuns.status, ["queued", "running"])
          : undefined,
      ),
    )
    .returning();
  return row;
}

export async function markPrReviewFixTriggered(
  runId: string,
): Promise<{ alreadyTriggered: boolean }> {
  const [updated] = await db
    .update(prReviewRuns)
    .set({
      fixTriggeredAt: sql`coalesce(${prReviewRuns.fixTriggeredAt}, now())`,
    })
    .where(
      and(
        eq(prReviewRuns.id, runId),
        sql`${prReviewRuns.fixTriggeredAt} is null`,
      ),
    )
    .returning({ id: prReviewRuns.id });

  return { alreadyTriggered: !updated };
}
