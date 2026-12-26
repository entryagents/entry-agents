import { and, count, eq, gte, inArray } from "drizzle-orm";
import { NextResponse } from "next/server";
import type { z } from "zod";
import { requireOwnedSessionChat } from "@/app/api/sessions/_lib/session-context";
import {
  diagnosticEventSchema,
  MAX_DIAGNOSTIC_BODY_BYTES,
  type ChatDiagnosticDetails,
} from "@/lib/chat/chat-diagnostic-schema";
import { db } from "@/lib/db/client";
import { chatDiagnosticEvents, chats, workflowRuns } from "@/lib/db/schema";
import { checkRateLimit, rateLimitKey } from "@/lib/rate-limit";
import { getServerSession } from "@/lib/session/get-server-session";

export const dynamic = "force-dynamic";

const MAX_EVENTS_PER_CHAT_WINDOW = 20;
const MAX_EVENTS_PER_USER_WINDOW = 60;
const WINDOW_MS = 5 * 60 * 1000;

class DiagnosticBodyTooLargeError extends Error {
  override name = "DiagnosticBodyTooLargeError";
}

/** Bound chunked bodies too, not merely declared Content-Length. */
async function readDiagnosticJson(req: Request): Promise<unknown> {
  const length = req.headers.get("content-length");
  if (length !== null && Number(length) > MAX_DIAGNOSTIC_BODY_BYTES) {
    throw new DiagnosticBodyTooLargeError();
  }
  const reader = req.body?.getReader();
  if (!reader) throw new Error("Missing payload");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let text = "";
  let complete = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        complete = true;
        break;
      }
      bytes += value.byteLength;
      if (bytes > MAX_DIAGNOSTIC_BODY_BYTES)
        throw new DiagnosticBodyTooLargeError();
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return JSON.parse(text);
  } finally {
    if (!complete) void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export async function POST(
  req: Request,
  context: { params: Promise<{ sessionId: string; chatId: string }> },
) {
  const session = await getServerSession();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const userId = session.user.id;
  const { sessionId, chatId } = await context.params;
  if (!sessionId || !chatId || sessionId.length > 128 || chatId.length > 128) {
    return NextResponse.json(
      { error: "Invalid session or chat ID" },
      { status: 400 },
    );
  }

  // Prevent one account from spreading diagnostic noise across many chats.
  // Redis may fail open, so a DB-backed per-chat cap is enforced below too.
  const limited = await checkRateLimit({
    key: rateLimitKey(["chat-diagnostic", userId]),
    limit: MAX_EVENTS_PER_USER_WINDOW,
    windowMs: WINDOW_MS,
  });
  if (limited) return limited;

  let parsed: z.infer<typeof diagnosticEventSchema>;
  try {
    parsed = diagnosticEventSchema.parse(await readDiagnosticJson(req));
  } catch (error) {
    if (error instanceof DiagnosticBodyTooLargeError) {
      return NextResponse.json({ error: "Payload too large" }, { status: 413 });
    }
    return NextResponse.json({ error: "Invalid payload" }, { status: 400 });
  }

  try {
    const owned = await requireOwnedSessionChat({ userId, sessionId, chatId });
    if (!owned.ok) return owned.response;
    // Administrative read access is not a reason to submit another owner's
    // client-generated diagnostic. Attribution is to the actual chat owner.
    if (owned.sessionRecord.userId !== userId) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const inserted = await db.transaction(async (tx) => {
      // Serialize count+insert on the existing owned chat row. Plain count
      // then insert races in concurrent requests and exceeds the strict cap.
      const [chat] = await tx
        .select({ id: chats.id, activeStreamId: chats.activeStreamId })
        .from(chats)
        .where(and(eq(chats.id, chatId), eq(chats.sessionId, sessionId)))
        .for("update");
      if (!chat) return "not-found" as const;
      const since = new Date(Date.now() - WINDOW_MS);
      const existing = await tx
        .select({ total: count() })
        .from(chatDiagnosticEvents)
        .where(
          and(
            eq(chatDiagnosticEvents.chatId, chatId),
            gte(chatDiagnosticEvents.createdAt, since),
          ),
        );
      if (Number(existing[0]?.total ?? 0) >= MAX_EVENTS_PER_CHAT_WINDOW) {
        return "rate-capped" as const;
      }

      const details: ChatDiagnosticDetails = { ...parsed.details };
      const requestedRunIds = [
        ...new Set(
          [
            parsed.workflowRunId,
            details.clientRunId,
            details.serverRunId,
          ].filter(
            (id): id is string =>
              typeof id === "string" && id !== chat.activeStreamId,
          ),
        ),
      ];
      // A handoff may refer to an old run. Accept only a run that is current
      // for this chat or is independently recorded for the same chat/owner.
      // Unknown IDs become null rather than attributing the event to a
      // different user's run. Timing and divergence reason remain useful.
      const verifiedRuns = new Set<string>();
      if (chat.activeStreamId) verifiedRuns.add(chat.activeStreamId);
      if (requestedRunIds.length > 0) {
        const recorded = await tx
          .select({ id: workflowRuns.id })
          .from(workflowRuns)
          .where(
            and(
              inArray(workflowRuns.id, requestedRunIds),
              eq(workflowRuns.chatId, chatId),
              eq(workflowRuns.sessionId, sessionId),
              eq(workflowRuns.userId, userId),
            ),
          );
        for (const run of recorded) verifiedRuns.add(run.id);
      }
      const verifiedRun = (id: string | null | undefined) =>
        id && verifiedRuns.has(id) ? id : null;
      if (details.clientRunId !== undefined)
        details.clientRunId = verifiedRun(details.clientRunId);
      if (details.serverRunId !== undefined)
        details.serverRunId = verifiedRun(details.serverRunId);

      await tx.insert(chatDiagnosticEvents).values({
        id: crypto.randomUUID(),
        chatId,
        sessionId,
        workflowRunId: verifiedRun(parsed.workflowRunId),
        userId,
        eventType: parsed.eventType,
        detailsJson: details,
      });
      return "inserted" as const;
    });
    if (inserted === "not-found")
      return NextResponse.json({ error: "Chat not found" }, { status: 404 });
    if (inserted === "rate-capped")
      return NextResponse.json({ ok: true, dropped: "rate-capped" });
    return NextResponse.json({ ok: true });
  } catch (error) {
    // Driver messages may include SQL parameter values; never log client data.
    console.error(
      "[chat/diagnostics] Failed to record event:",
      error instanceof Error ? error.name : "UnknownError",
    );
    return NextResponse.json({ ok: false }, { status: 500 });
  }
}
