import { getUserManagedFeatureAccess } from "@/lib/billing/managed-feature-access-server";
import {
  managedFeatureForSessionKind,
  managedFeatureDeniedResponse,
} from "@/lib/billing/managed-feature-access";
import { and, desc, eq } from "drizzle-orm";
import { SAVED_PROMPT_FAILURE_NOTICE } from "@/lib/chat/queue-failure-notice";
import { db } from "@/lib/db/client";
import { chats, chatMessages, chatSteeringInbox } from "@/lib/db/schema";
import {
  applyQueueMutation,
  queueMutationSchema,
  type QueuedPrompt,
} from "@/lib/chat/queue-mutations";
import { getChatById } from "@/lib/db/sessions";
import {
  type ChatRecord,
  requireAuthenticatedUser,
  requireOwnedChatById,
  type SessionRecord,
} from "@/app/api/chat/_lib/chat-context";

/**
 * Server-backed composer queue.
 *
 * The queue is stored on the chat row, drained durably on the server at the end
 * of each workflow turn (via `startNextQueuedWorkflowStep`), so switching
 * chats, reloading, or closing the tab preserves and executes queued prompts
 * without depending on client connectivity.
 */

const MAX_QUEUED_PROMPTS = 20;
const MAX_TEXT_LENGTH = 8_000;

/** Result of the POST enqueue — the full flag must be read under the lock. */
type QueuePostOutcome = {
  full: boolean;
  queued: QueuedPrompt[];
};

type RouteContext = { params: Promise<{ chatId: string }> };

function normalize(value: unknown): QueuedPrompt[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (item): item is QueuedPrompt =>
      !!item &&
      typeof item === "object" &&
      typeof (item as QueuedPrompt).id === "string" &&
      typeof (item as QueuedPrompt).text === "string" &&
      !!(item as QueuedPrompt).payload &&
      typeof (item as QueuedPrompt).payload === "object",
  );
}

async function readQueue(chatId: string): Promise<QueuedPrompt[]> {
  const rows = await db
    .select({ queuedPrompts: chats.queuedPrompts })
    .from(chats)
    .where(eq(chats.id, chatId))
    .limit(1);
  return normalize(rows[0]?.queuedPrompts);
}

async function withQueuedPrompts<T>(
  chatId: string,
  mutate: (
    queue: QueuedPrompt[],
    tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
    canSteer: boolean,
  ) =>
    | Promise<{ next: QueuedPrompt[]; result: T }>
    | { next: QueuedPrompt[]; result: T },
): Promise<T> {
  return db.transaction(async (tx) => {
    const rows = await tx
      .select({
        queuedPrompts: chats.queuedPrompts,
        activeStreamId: chats.activeStreamId,
        status: chats.status,
      })
      .from(chats)
      .where(eq(chats.id, chatId))
      .limit(1)
      .for("update");

    const { next, result } = await mutate(
      normalize(rows[0]?.queuedPrompts),
      tx,
      Boolean(rows[0]?.activeStreamId && rows[0]?.status !== "cancelled"),
    );

    await tx
      .update(chats)
      .set({ queuedPrompts: next.length > 0 ? next : null })
      .where(eq(chats.id, chatId));

    return result;
  });
}

async function authorize(context: RouteContext): Promise<
  | {
      ok: true;
      chatId: string;
      userId: string;
      sessionRecord: SessionRecord;
      chat: ChatRecord;
    }
  | { ok: false; response: Response }
> {
  const authResult = await requireAuthenticatedUser();
  if (!authResult.ok) {
    return { ok: false, response: authResult.response };
  }

  const { chatId } = await context.params;
  const chatContext = await requireOwnedChatById({
    chatId,
    userId: authResult.userId,
  });
  if (!chatContext.ok) {
    return { ok: false, response: chatContext.response };
  }

  return {
    ok: true,
    chatId,
    userId: authResult.userId,
    sessionRecord: chatContext.sessionRecord,
    chat: chatContext.chat,
  };
}

export async function GET(_req: Request, context: RouteContext) {
  const auth = await authorize(context);
  if (!auth.ok) return auth.response;

  const hasActiveStream =
    auth.chat.activeStreamId !== null && auth.chat.status !== "cancelled";
  const queued = await readQueue(auth.chatId);
  const feature = managedFeatureForSessionKind(auth.sessionRecord.kind);
  const access =
    feature && queued.length > 0 && !hasActiveStream
      ? await getUserManagedFeatureAccess(auth.userId, feature)
      : null;
  let blockedReason = access && !access.allowed ? access.reason : undefined;
  if (
    !blockedReason &&
    !hasActiveStream &&
    auth.chat.status === "failed" &&
    queued.length === 0
  ) {
    // A queue head is persisted before workflow launch. If launch and retry
    // restoration both fail, the failed chat and latest user row remain
    // durable. Reconstruct only the observable failure, not its cause.
    const [latest] = await db
      .select({ role: chatMessages.role })
      .from(chatMessages)
      .where(eq(chatMessages.chatId, auth.chatId))
      .orderBy(desc(chatMessages.createdAt), desc(chatMessages.id))
      .limit(1)
      .catch(() => []);
    if (latest?.role === "user") blockedReason = SAVED_PROMPT_FAILURE_NOTICE;
  }
  return Response.json({
    queued,
    hasActiveStream,
    ...(blockedReason ? { blockedReason } : {}),
  });
}

export async function POST(req: Request, context: RouteContext) {
  const auth = await authorize(context);
  if (!auth.ok) return auth.response;

  if (
    auth.sessionRecord.kind === "pr_review" ||
    auth.sessionRecord.readOnlyGithub ||
    (auth.sessionRecord.kind === "automation" &&
      (auth.chat.activeStreamId ||
        auth.chat.status === "queued" ||
        auth.chat.status === "running"))
  ) {
    return Response.json(
      {
        error:
          "Original automated run history is isolated. Wait for completion or start a separate chat.",
      },
      { status: 409 },
    );
  }

  const feature = managedFeatureForSessionKind(auth.sessionRecord.kind);
  if (feature) {
    const access = await getUserManagedFeatureAccess(auth.userId, feature);
    if (!access.allowed) return managedFeatureDeniedResponse(access);
  }

  const body = (await req.json().catch(() => ({}))) as {
    text?: unknown;
    payload?: unknown;
    modelId?: unknown;
    reasoningEffort?: unknown;
    id?: unknown;
  };

  const text = typeof body.text === "string" ? body.text.trim() : "";
  if (!text) {
    return Response.json({ error: "text is required" }, { status: 400 });
  }
  if (!body.payload || typeof body.payload !== "object") {
    return Response.json(
      { error: "payload is required -- a queued message must be re-sendable" },
      { status: 400 },
    );
  }
  if (text.length > MAX_TEXT_LENGTH) {
    return Response.json(
      { error: `Queued messages are capped at ${MAX_TEXT_LENGTH} characters` },
      { status: 400 },
    );
  }

  // Enforce maximum 5 attachments per queued message
  const payloadObj = body.payload as Record<string, unknown>;
  const payloadFiles = Array.isArray(payloadObj.files) ? payloadObj.files : [];
  const payloadParts = Array.isArray(payloadObj.parts) ? payloadObj.parts : [];
  const partAttachments = payloadParts.filter(
    (p) =>
      typeof p === "object" &&
      p !== null &&
      "type" in p &&
      ((p as { type: string }).type === "file" ||
        (p as { type: string }).type === "image" ||
        (p as { type: string }).type === "data-snippet"),
  );
  if (payloadFiles.length + partAttachments.length > 5) {
    return Response.json(
      { error: "Maximum 5 attachments allowed per message" },
      { status: 400 },
    );
  }

  const outcome = await withQueuedPrompts(
    auth.chatId,
    async (
      queued,
      tx,
    ): Promise<{ next: QueuedPrompt[]; result: QueuePostOutcome }> => {
      // An acknowledgement may have been lost after the queue worker already
      // persisted this exact user message. Do not re-enqueue it.
      if (typeof body.id === "string" && body.id) {
        if (queued.some((item) => item.id === body.id))
          return { next: queued, result: { full: false, queued } };
        const [consumed] = await tx
          .select({ id: chatMessages.id })
          .from(chatMessages)
          .where(
            and(
              eq(chatMessages.id, body.id),
              eq(chatMessages.chatId, auth.chatId),
              eq(chatMessages.role, "user"),
            ),
          )
          .limit(1);
        if (consumed) return { next: queued, result: { full: false, queued } };
      }
      if (queued.length >= MAX_QUEUED_PROMPTS) {
        return { next: queued, result: { full: true, queued } };
      }

      const prompt: QueuedPrompt = {
        id:
          typeof body.id === "string" && body.id
            ? body.id
            : crypto.randomUUID(),
        text,
        payload: body.payload,
        modelId: typeof body.modelId === "string" ? body.modelId : null,
        reasoningEffort:
          typeof body.reasoningEffort === "string" && body.reasoningEffort
            ? body.reasoningEffort
            : null,
        createdAt: new Date().toISOString(),
      };

      const next = queued.some((item) => item.id === prompt.id)
        ? queued
        : [...queued, prompt];

      return { next, result: { full: false, queued: next } };
    },
  );

  if (outcome.full) {
    return Response.json(
      { error: `Queue is full (${MAX_QUEUED_PROMPTS} messages)` },
      { status: 409 },
    );
  }

  let queued = outcome.queued;
  let started = false;
  let blockedReason: string | undefined;

  const freshChat =
    (await getChatById(auth.chatId).catch(() => null)) ?? auth.chat;
  let activeStreamId = freshChat.activeStreamId ?? null;
  let chatStatus = freshChat.status;

  if (activeStreamId !== null) {
    try {
      const [
        { verifyRunStateWithStatus },
        { compareAndSetChatActiveStreamId, setChatRunStatus },
      ] = await Promise.all([
        import("@/lib/workflow-run-recovery"),
        import("@/lib/db/sessions"),
      ]);
      const { outcome: runOutcome, terminalStatus } =
        await verifyRunStateWithStatus(activeStreamId);
      if (runOutcome === "gone") {
        const cleared = await compareAndSetChatActiveStreamId(
          auth.chatId,
          activeStreamId,
          null,
        ).catch(() => false);
        if (cleared) {
          activeStreamId = null;
          chatStatus = terminalStatus ?? "idle";
          await setChatRunStatus(auth.chatId, chatStatus, {
            onlyIfActiveStreamId: null,
          }).catch(() => {});
        }
      }
    } catch {
      // Best-effort stale-run check; leave activeStreamId untouched on error.
    }
  }

  if (
    activeStreamId === null &&
    (chatStatus === "idle" ||
      chatStatus === "completed" ||
      chatStatus === "failed" ||
      chatStatus === "cancelled")
  ) {
    try {
      const [{ startNextQueuedWorkflowInternal }, { getServerSession }] =
        await Promise.all([
          import("@/app/workflows/chat-post-finish"),
          import("@/lib/session/get-server-session"),
        ]);
      const session = await getServerSession();
      const startedRun = await startNextQueuedWorkflowInternal({
        chatId: auth.chatId,
        sessionId: auth.sessionRecord.id,
        userId: auth.userId,
        requestUrl: req.url,
        authSession: session ?? null,
        allowFromCancelled: true,
      });
      started = startedRun.started;
      blockedReason = startedRun.blockedReason;
      if (started || blockedReason) {
        queued = await readQueue(auth.chatId).catch(() => outcome.queued);
      }
    } catch {
      // Best-effort start; the prompt stays durably queued on the chat row.
    }
  }

  return Response.json({
    queued,
    ...(started ? { started: true } : {}),
    ...(blockedReason ? { blockedReason } : {}),
  });
}

// The old whole-list PUT is not safe: even with a DB lock it can replace
// newer queue entries from a stale browser. Older clients must refresh.
export async function PUT(_req: Request, context: RouteContext) {
  const auth = await authorize(context);
  if (!auth.ok) return auth.response;
  return Response.json(
    {
      error: "Queue editing changed; refresh this page",
      queued: await readQueue(auth.chatId),
    },
    { status: 409 },
  );
}

export async function PATCH(req: Request, context: RouteContext) {
  const auth = await authorize(context);
  if (!auth.ok) return auth.response;
  const parsed = queueMutationSchema.safeParse(
    await req.json().catch(() => null),
  );
  if (!parsed.success)
    return Response.json({ error: "Invalid queue operation" }, { status: 400 });
  if (
    parsed.data.op === "steer" &&
    (auth.sessionRecord.kind === "pr_review" ||
      auth.sessionRecord.kind === "automation" ||
      auth.sessionRecord.readOnlyGithub)
  ) {
    return Response.json(
      {
        error:
          "Original automated run history is isolated. Start a separate chat to steer an agent.",
      },
      { status: 409 },
    );
  }
  const result = await withQueuedPrompts(
    auth.chatId,
    async (queue, tx, canSteer) => {
      const outcome = applyQueueMutation(queue, parsed.data, canSteer);
      if (outcome.ok && outcome.steeringText !== undefined) {
        // Inbox insert and queue removal are one transaction. A network drop
        // can no longer lose the prompt between two independent requests.
        await tx.insert(chatSteeringInbox).values({
          id: `inbox_${crypto.randomUUID()}`,
          chatId: auth.chatId,
          userId: auth.userId,
          content: outcome.steeringText,
          status: "unread",
        });
      }
      return { next: outcome.queued, result: outcome };
    },
  );
  return Response.json(result, { status: result.ok ? 200 : 409 });
}

export async function DELETE(req: Request, context: RouteContext) {
  const auth = await authorize(context);
  if (!auth.ok) return auth.response;

  const id = new URL(req.url).searchParams.get("id");
  if (!id) {
    return Response.json({ error: "id is required" }, { status: 400 });
  }

  const queued = await withQueuedPrompts(auth.chatId, (current) => {
    const next = current.filter((item) => item.id !== id);
    return { next, result: next };
  });

  return Response.json({ queued });
}

export const dynamic = "force-dynamic";
