import "server-only";
import { isDeepStrictEqual } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { db } from "./client";
import {
  chatSegmentHandoffIntents as intents,
  chats,
  sessions,
  chatMessages,
  type NewChatMessage,
} from "./schema";
import type { ContinuationCheckpointScope } from "./sessions";

export type SegmentHandoffScope = ContinuationCheckpointScope & {
  nextStepOffset: number;
  launchDigest: string;
};
export type SegmentHandoffIntent = typeof intents.$inferSelect;
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type IntentResult =
  | { kind: "claimed" | "existing"; intent: SegmentHandoffIntent }
  | { kind: "absent" | "conflict" };
// Canonical JSON wire digest: only a digest persists; no raw prompt,
// system/tool data or auth session is duplicated.
export function segmentLaunchDigest(value: unknown): string {
  const encoded = JSON.stringify(value, (_key, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        )
      : v,
  );
  return createHash("sha256")
    .update("entry-segment-launch-v1:" + encoded)
    .digest("hex");
}
function matches(row: SegmentHandoffIntent, s: SegmentHandoffScope): boolean {
  return (
    row.sourceRunId === s.workflowRunId &&
    row.userId === s.userId &&
    row.sessionId === s.sessionId &&
    row.chatId === s.chatId &&
    row.assistantId === s.assistantId &&
    row.nextStepOffset === s.nextStepOffset &&
    row.launchDigest === s.launchDigest
  );
}
async function lockChat(tx: Tx, s: ContinuationCheckpointScope) {
  const [session] = await tx
    .select({ id: sessions.id })
    .from(sessions)
    .where(and(eq(sessions.id, s.sessionId), eq(sessions.userId, s.userId)))
    .for("share");
  if (!session) return null;
  const [chat] = await tx
    .select({
      sessionId: chats.sessionId,
      status: chats.status,
      activeStreamId: chats.activeStreamId,
      lastSettledStreamId: chats.lastSettledStreamId,
      activeAssistantIdentity: chats.activeAssistantIdentity,
      revision: chats.assistantCheckpointRevision,
    })
    .from(chats)
    .where(eq(chats.id, s.chatId))
    .for("update");
  return chat && chat.sessionId === s.sessionId ? chat : null;
}
function owns(
  chat: Awaited<ReturnType<typeof lockChat>>,
  runId: string,
  assistantId: string,
) {
  return Boolean(
    chat &&
    chat.status !== "cancelled" &&
    chat.activeStreamId === runId &&
    chat.activeAssistantIdentity?.workflowRunId === runId &&
    chat.activeAssistantIdentity.assistantMessageId === assistantId,
  );
}
async function checkpointDigest(
  tx: Tx,
  s: ContinuationCheckpointScope,
  data?: NewChatMessage,
): Promise<string | null> {
  const exact = data
    ? and(
        sql`${chatMessages.parts}=${JSON.stringify(data.parts)}::jsonb`,
        data.metadata == null
          ? sql`coalesce(${chatMessages.metadata},'null'::jsonb)='null'::jsonb`
          : sql`(coalesce(${chatMessages.metadata},'{}'::jsonb)||${JSON.stringify(data.metadata)}::jsonb)=coalesce(${chatMessages.metadata},'{}'::jsonb)`,
      )
    : undefined;
  const [row] = await tx
    .select({
      digest: sql<string>`encode(sha256(convert_to(jsonb_build_array(${chatMessages.parts},${chatMessages.metadata})::text,'UTF8')),'hex')`,
    })
    .from(chatMessages)
    .where(
      and(
        eq(chatMessages.id, s.assistantId),
        eq(chatMessages.chatId, s.chatId),
        eq(chatMessages.role, "assistant"),
        exact,
      ),
    )
    .limit(1);
  return row?.digest ?? null;
}
export async function readSegmentHandoffIntent(
  s: SegmentHandoffScope,
): Promise<IntentResult> {
  const [row] = await db
    .select()
    .from(intents)
    .where(eq(intents.sourceRunId, s.workflowRunId))
    .limit(1);
  return !row
    ? { kind: "absent" }
    : matches(row, s)
      ? { kind: "existing", intent: row }
      : { kind: "conflict" };
}
/** Commit a source-run intent before ANY SDK start. Only the acknowledged
 * insert authorizes one attempt. Lost insert ack is lookup-only. */
export async function reserveSegmentHandoffIntent(
  s: SegmentHandoffScope,
  data: NewChatMessage,
): Promise<IntentResult> {
  if (
    data.id !== s.assistantId ||
    data.role !== "assistant" ||
    data.chatId !== s.chatId ||
    !Number.isSafeInteger(s.nextStepOffset) ||
    s.nextStepOffset < 0 ||
    s.nextStepOffset > 2147483647
  )
    return { kind: "conflict" };
  return db.transaction(async (tx) => {
    const chat = await lockChat(tx, s);
    if (!owns(chat, s.workflowRunId, s.assistantId))
      return { kind: "conflict" };
    const [prior] = await tx
      .select()
      .from(intents)
      .where(eq(intents.sourceRunId, s.workflowRunId))
      .limit(1);
    if (prior)
      return matches(prior, s)
        ? { kind: "existing", intent: prior }
        : { kind: "conflict" };
    const digest = await checkpointDigest(tx, s, data);
    if (!digest) return { kind: "conflict" };
    const [row] = await tx
      .insert(intents)
      .values({
        sourceRunId: s.workflowRunId,
        intentId: randomUUID(),
        hookToken: "entry-segment-v1-" + randomUUID(),
        userId: s.userId,
        sessionId: s.sessionId,
        chatId: s.chatId,
        assistantId: s.assistantId,
        nextStepOffset: s.nextStepOffset,
        launchDigest: s.launchDigest,
        checkpointDigest: digest,
        checkpointRevision: chat!.revision,
        state: "starting",
      })
      .onConflictDoNothing()
      .returning();
    return row ? { kind: "claimed", intent: row } : { kind: "conflict" };
  });
}
/** Bind only a previously externally verified run, to exact old checkpoint.
 * CAS and accepted intent commit together. */
async function bindSegmentHandoff(
  s: SegmentHandoffScope,
  expected: SegmentHandoffIntent,
  runId: string,
): Promise<boolean> {
  if (
    !runId ||
    runId === s.workflowRunId ||
    runId.length > 256 ||
    !matches(expected, s)
  )
    return false;
  return db.transaction(async (tx) => {
    const chat = await lockChat(tx, s);
    if (!chat) return false;
    const [row] = await tx
      .select()
      .from(intents)
      .where(eq(intents.sourceRunId, s.workflowRunId))
      .for("update");
    if (
      !row ||
      !matches(row, s) ||
      row.intentId !== expected.intentId ||
      row.hookToken !== expected.hookToken ||
      row.checkpointDigest !== expected.checkpointDigest ||
      row.checkpointRevision !== expected.checkpointRevision
    )
      return false;
    // Historical acknowledgement replay is observation only, no new start
    // or mutation of a successor or another current owner.
    if (row.state === "bound")
      return (
        row.successorRunId === runId &&
        (chat.activeStreamId === runId ||
          (chat.activeStreamId === null && chat.lastSettledStreamId === runId))
      );
    if (
      !owns(chat, s.workflowRunId, s.assistantId) ||
      chat.revision !== row.checkpointRevision ||
      (await checkpointDigest(tx, s)) !== row.checkpointDigest
    )
      return false;
    const [updated] = await tx
      .update(chats)
      .set({
        activeStreamId: runId,
        activeAssistantIdentity: {
          workflowRunId: runId,
          assistantMessageId: s.assistantId,
        },
        status: "running",
        runStatusUpdatedAt: new Date(),
      })
      .where(
        and(eq(chats.id, s.chatId), eq(chats.activeStreamId, s.workflowRunId)),
      )
      .returning({ id: chats.id });
    if (!updated) return false;
    const [bound] = await tx
      .update(intents)
      .set({ state: "bound", successorRunId: runId })
      .where(
        and(
          eq(intents.sourceRunId, s.workflowRunId),
          eq(intents.state, "starting"),
        ),
      )
      .returning({ id: intents.intentId });
    if (!bound) throw new Error("Segment intent publication unconfirmed");
    return true;
  });
}
function hookMetadata(intent: SegmentHandoffIntent) {
  return {
    version: 1,
    intentId: intent.intentId,
    sourceRunId: intent.sourceRunId,
    launchDigest: intent.launchDigest,
    checkpointDigest: intent.checkpointDigest,
    checkpointRevision: intent.checkpointRevision,
  };
}
export function segmentHandoffStartHook(intent: SegmentHandoffIntent) {
  return {
    token: intent.hookToken,
    minRetention: "7d" as const,
    metadata: hookMetadata(intent),
  };
}
/** No fallback to a supplied run ID or a conflict error's candidate. Only
 * exact positive retained SDK hook and run status can bind a new successor. */
export async function recoverSegmentHandoff(
  s: SegmentHandoffScope,
  intent: SegmentHandoffIntent,
  expectedRunId?: string,
): Promise<string | null> {
  if (!matches(intent, s)) return null;
  if (intent.state === "bound") {
    const id = intent.successorRunId;
    return id &&
      (!expectedRunId || expectedRunId === id) &&
      (await bindSegmentHandoff(s, intent, id))
      ? id
      : null;
  }
  try {
    const { getHookByToken, getRun } = await import("workflow/api");
    const hook = await getHookByToken(intent.hookToken);
    if (
      !hook.runId ||
      hook.token !== intent.hookToken ||
      (expectedRunId && hook.runId !== expectedRunId) ||
      !isDeepStrictEqual(await hook.metadata, hookMetadata(intent))
    )
      return null;
    const status = await getRun(hook.runId).status;
    if (status !== "pending" && status !== "running") return null;
    if (await bindSegmentHandoff(s, intent, hook.runId)) return hook.runId;
  } catch {
    // The app binding may have committed despite a lost ACK. Re-observe
    // only the exact durable bound row; never make a fresh SDK start.
    try {
      const prior = await readSegmentHandoffIntent(s);
      if (
        prior.kind === "existing" &&
        prior.intent.state === "bound" &&
        prior.intent.successorRunId &&
        (!expectedRunId || expectedRunId === prior.intent.successorRunId) &&
        (await bindSegmentHandoff(s, prior.intent, prior.intent.successorRunId))
      )
        return prior.intent.successorRunId;
    } catch {
      /* remains unknown */
    }
  }
  return null;
}

/** Child admission: before history/inference, never infer authority from
 * hook possession or new run ID. Pending intent is not permission. */
export async function verifySegmentSuccessorAdmission(
  input: ContinuationCheckpointScope & {
    intentId: string;
    sourceRunId: string;
    nextStepOffset: number;
    launchDigest: string;
  },
): Promise<"waiting" | "denied" | "admitted"> {
  const s = { ...input, workflowRunId: input.sourceRunId };
  return db.transaction(async (tx) => {
    const chat = await lockChat(tx, s);
    const [row] = await tx
      .select()
      .from(intents)
      .where(eq(intents.sourceRunId, s.workflowRunId))
      .limit(1);
    if (
      !chat ||
      !row ||
      row.intentId !== input.intentId ||
      row.userId !== s.userId ||
      row.sessionId !== s.sessionId ||
      row.chatId !== s.chatId ||
      row.assistantId !== s.assistantId ||
      row.nextStepOffset !== input.nextStepOffset ||
      row.launchDigest !== input.launchDigest ||
      chat.revision !== row.checkpointRevision ||
      (await checkpointDigest(tx, s)) !== row.checkpointDigest
    )
      return "denied";
    if (row.state === "starting")
      return owns(chat, s.workflowRunId, s.assistantId) ? "waiting" : "denied";
    return row.successorRunId === input.workflowRunId &&
      owns(chat, input.workflowRunId, s.assistantId)
      ? "admitted"
      : "denied";
  });
}
