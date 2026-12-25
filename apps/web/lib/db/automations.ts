import { and, desc, eq, inArray, lt, ne, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db } from "./client";
import {
  automationMemory,
  automationRuns,
  automations,
  prReviewRuns,
  repoReviewConfigs,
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
  return db.query.automations.findMany({
    where: and(
      eq(automations.status, "active"),
      lt(automations.nextRunAt, cutoff),
    ),
    limit: 50,
  });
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
    .where(eq(automationRuns.id, runId))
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
  const completedAt = new Date();
  const [run] = await db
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
    .where(eq(automationRuns.id, params.runId))
    .returning();

  const existing = await getAutomationById(params.automationId);
  if (!existing) {
    return { run, autoPaused: false, consecutiveFailures: 0 };
  }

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

  await db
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

export async function findExistingPrReviewRunForSha(params: {
  userId: string;
  repoOwner: string;
  repoName: string;
  prNumber: number;
  headSha: string;
}): Promise<PrReviewRunRow | undefined> {
  return db.query.prReviewRuns.findFirst({
    where: and(
      eq(prReviewRuns.userId, params.userId),
      eq(prReviewRuns.repoOwner, params.repoOwner),
      eq(prReviewRuns.repoName, params.repoName),
      eq(prReviewRuns.prNumber, params.prNumber),
      eq(prReviewRuns.headSha, params.headSha),
      ne(prReviewRuns.status, "failed"),
      ne(prReviewRuns.status, "cancelled"),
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
