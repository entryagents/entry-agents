/**
 * Dormant preparation authority. No root db import, runtime caller, provider
 * permission, SDK start, stream ownership or effect settlement. An explicit
 * start receipt and full worker/billing/Stop fence are required before any
 * scheduler can call this. Never enable it beside a legacy scheduler.
 */
import { createHash, randomUUID } from "node:crypto";
import { and, eq, isNull, sql } from "drizzle-orm";
import { computeNextRunAt } from "@/lib/automations/schedule";
import { buildAutomationTaskEnvelope } from "@/lib/automations/task-envelope";
import { evaluateManagedFeatureAccess } from "@/lib/billing/managed-feature-access";
import type { DrizzleClient } from "./client-impl";
import {
  type AutomationRow,
  automationRuns,
  automations,
  chatMessages,
  chats,
  scheduledAutomationOccurrences as occurrences,
  sessions,
  users,
} from "./schema";

export const SCHEDULED_OCCURRENCE_RUNTIME_ENABLED = false as const;
type Db = Pick<DrizzleClient, "transaction">;
type Occurrence = typeof occurrences.$inferSelect;
type Scope = Readonly<{
  automationId: string;
  ownerId: string;
  schedulerRunId: string;
  deploymentId: string;
  scheduledAt: Date;
}>;
type Result =
  | { kind: "prepared" | "existing"; occurrence: Occurrence }
  | { kind: "held" };

function digest(value: unknown): string {
  const canonical = JSON.stringify(value, (_key, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        )
      : v,
  );
  return createHash("sha256")
    .update("entry-scheduled-occurrence-v1:" + canonical)
    .digest("hex");
}

function taskDigest(a: AutomationRow) {
  return digest({
    name: a.name,
    description: a.description,
    prompt: a.prompt,
    scheduleType: a.scheduleType,
    scheduleConfig: a.scheduleConfig,
    timezone: a.timezone,
    executionMode: a.executionMode,
    repoOwner: a.repoOwner,
    repoName: a.repoName,
    repoBranch: a.repoBranch,
    modelId: a.modelId,
    reasoningEffort: a.reasoningEffort,
    maxSpendCentsPerRun: a.maxSpendCentsPerRun,
    notifyEmailOn: a.notifyEmailOn,
  });
}

/** Prepare only sandbox-free occurrences with an explicit stored model.
 * Plan checks are admission hygiene, NOT a reservation or spend guarantee.
 * Ownership is an app row CAS, not a World or cross-store effect fence. */
export async function prepareScheduledOccurrence(
  db: Db,
  input: Scope,
): Promise<Result> {
  const held = { kind: "held" } as const;
  if (
    !input.ownerId ||
    !input.automationId ||
    !/^wrun_[0-9A-HJKMNP-TV-Z]{26}$/.test(input.schedulerRunId) ||
    !/^entry-[a-f0-9]{40}$/.test(input.deploymentId) ||
    !Number.isFinite(input.scheduledAt.getTime())
  )
    return held;

  return db.transaction(async (tx) => {
    // Owner-first lock order, then automation. Other owners cannot redirect
    // the occurrence or produce a chat under the supplied account.
    const [owner] = await tx
      .select({
        id: users.id,
        plan: users.plan,
        isAdmin: users.isAdmin,
        billingCycleAnchor: users.billingCycleAnchor,
        credits: users.creditBalanceCents,
      })
      .from(users)
      .where(eq(users.id, input.ownerId))
      .for("update");
    if (!owner) return held;
    const [automation] = await tx
      .select()
      .from(automations)
      .where(
        and(
          eq(automations.id, input.automationId),
          eq(automations.userId, owner.id),
        ),
      )
      .for("update");
    if (
      !automation ||
      automation.status !== "active" ||
      automation.schedulerRunId !== input.schedulerRunId ||
      automation.executionMode !== "sandbox_free" ||
      !automation.modelId
    )
      return held;

    const [clock] = await tx.execute<{ epoch: number }>(
      sql`select extract(epoch from clock_timestamp())::float8 as epoch`,
    );
    if (!clock || !Number.isFinite(clock.epoch)) return held;
    const now = new Date(clock.epoch * 1000);
    if (
      !evaluateManagedFeatureAccess({
        feature: "automations",
        plan: owner.plan,
        isAdmin: owner.isAdmin,
        billingCycleAnchor: owner.billingCycleAnchor,
        nowMs: now.getTime(),
      }).allowed ||
      (!owner.isAdmin && owner.credits <= 0)
    )
      return held;

    const hash = taskDigest(automation);
    const parts = [
      {
        type: "text",
        text: buildAutomationTaskEnvelope({
          ...automation,
          triggerType: "scheduled",
        }),
      },
    ];
    const messageDigest = digest(parts);
    const [existing] = await tx
      .select()
      .from(occurrences)
      .where(eq(occurrences.automationId, input.automationId));
    if (existing) {
      // Missing/deleted input never clears unresolved occurrence identity.
      if (
        !existing.automationRunId ||
        !existing.sessionId ||
        !existing.chatId ||
        !existing.userMessageId
      )
        return held;
      const [linked] = await tx
        .select({
          runId: automationRuns.id,
          parts: chatMessages.parts,
        })
        .from(automationRuns)
        .innerJoin(sessions, eq(sessions.id, automationRuns.sessionId))
        .innerJoin(chats, eq(chats.id, automationRuns.chatId))
        .innerJoin(chatMessages, eq(chatMessages.chatId, chats.id))
        .where(
          and(
            eq(automationRuns.id, existing.automationRunId),
            eq(automationRuns.automationId, automation.id),
            eq(automationRuns.userId, owner.id),
            eq(automationRuns.triggerType, "scheduled"),
            eq(automationRuns.status, "queued"),
            isNull(automationRuns.workflowRunId),
            eq(sessions.id, existing.sessionId),
            eq(sessions.userId, owner.id),
            eq(sessions.kind, "automation"),
            eq(sessions.status, "running"),
            eq(chats.id, existing.chatId),
            eq(chats.sessionId, sessions.id),
            eq(chats.status, "queued"),
            isNull(chats.activeStreamId),
            eq(chatMessages.id, existing.userMessageId),
            eq(chatMessages.role, "user"),
          ),
        )
        .limit(1);
      if (!linked || digest(linked.parts) !== existing.messageDigest)
        return held;
      return existing.ownerId === owner.id &&
        existing.schedulerRunId === input.schedulerRunId &&
        existing.deploymentId === input.deploymentId &&
        existing.scheduledAt.getTime() === input.scheduledAt.getTime() &&
        existing.taskDigest === hash &&
        existing.messageDigest === messageDigest
        ? { kind: "existing", occurrence: existing }
        : held;
    }

    if (
      automation.nextRunAt?.getTime() !== input.scheduledAt.getTime() ||
      input.scheduledAt > now
    )
      return held;
    const next = computeNextRunAt(
      automation.scheduleType,
      automation.scheduleConfig,
      automation.timezone,
      now,
    );
    if (
      !Number.isFinite(next.getTime()) ||
      next <= now ||
      next <= input.scheduledAt
    )
      return held;

    const automationRunId = "arun_" + randomUUID();
    const sessionId = randomUUID();
    const chatId = randomUUID();
    const userMessageId = randomUUID();
    await tx.insert(sessions).values({
      id: sessionId,
      userId: owner.id,
      title: `[Automation] ${automation.name}`.slice(0, 140),
      kind: "automation",
      status: "running",
      permissionModeOverride: "fullAccess",
      repoOwner: automation.repoOwner,
      repoName: automation.repoName,
      branch: automation.repoBranch,
    });
    await tx.insert(chats).values({
      id: chatId,
      sessionId,
      title: `${automation.name} · ${now.toISOString().slice(0, 16).replace("T", " ")} UTC`,
      modelId: automation.modelId,
      reasoningEffort: automation.reasoningEffort,
      status: "queued",
      runStatusUpdatedAt: now,
    });
    await tx
      .insert(chatMessages)
      .values({ id: userMessageId, chatId, role: "user", parts });
    await tx.insert(automationRuns).values({
      id: automationRunId,
      automationId: automation.id,
      userId: owner.id,
      sessionId,
      chatId,
      triggerType: "scheduled",
      executionMode: "sandbox_free",
      status: "queued",
    });
    const [occurrence] = await tx
      .insert(occurrences)
      .values({
        id: randomUUID(),
        automationId: automation.id,
        ownerId: owner.id,
        schedulerRunId: input.schedulerRunId,
        deploymentId: input.deploymentId,
        scheduledAt: input.scheduledAt,
        proposedNextAt: next,
        automationRunId,
        sessionId,
        chatId,
        userMessageId,
        taskDigest: hash,
        messageDigest,
      })
      .returning();
    const [advanced] = await tx
      .update(automations)
      .set({ nextRunAt: next, updatedAt: now })
      .where(
        and(
          eq(automations.id, automation.id),
          eq(automations.userId, owner.id),
          eq(automations.schedulerRunId, input.schedulerRunId),
          eq(automations.status, "active"),
          eq(automations.nextRunAt, input.scheduledAt),
        ),
      )
      .returning({ id: automations.id });
    if (!occurrence || !advanced)
      throw new Error("Scheduled occurrence preparation lost CAS");
    return { kind: "prepared", occurrence };
  });
}
