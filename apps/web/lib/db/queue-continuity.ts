import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { QueuedPrompt } from "@/lib/chat/queue-mutations";
import type { DrizzleClient } from "./client-impl";
import {
  chats,
  chatMessages,
  sessions,
  chatContinuityEvents,
  chatIngressAttemptHeads,
  chatIngressAttempts,
} from "./schema";

import {
  appendContinuityEvent,
  continuityPilotUserId,
  isBoundedContinuityId,
  CONTINUITY_EVENT_VERSION as VERSION,
  QUEUE_ACCEPTED_KIND as KIND,
} from "./continuity-journal";

export const MAX_QUEUED_PROMPTS = 20;

export type QueueAdmissionReceipt = {
  commandId: string;
  sequence: string;
  queueAfterCount: number;
};
export type QueueAdmissionOutcome =
  | {
      kind: "accepted";
      queued: QueuedPrompt[];
      receipt?: QueueAdmissionReceipt;
    }
  | { kind: "full" }
  | { kind: "conflict" }
  | { kind: "not_found" }
  | { kind: "invalid" };

export function normalizeQueuedPrompts(value: unknown): QueuedPrompt[] {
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

/** Single explicit rollout account, off if absent; no global enable switch. */
export function queueContinuityShadowEnabled(userId: string): boolean {
  const enabledUser = continuityPilotUserId();
  return !!enabledUser && enabledUser === userId;
}

// This is a streaming canonical hash, not a second large serialized payload.
// Hash work is bounded and done before opening the transaction. Pilot-only
// limits prevent hostile/accidental deep JSON or enormous attachments from
// tying up its admission worker. No customer text is retained in the journal.
const MAX_CANONICAL_BYTES = 32 * 1024 * 1024;
const MAX_CANONICAL_DEPTH = 64;
const MAX_CANONICAL_NODES = 100_000;
function payloadHash(prompt: QueuedPrompt): string | null {
  const hash = createHash("sha256");
  let bytes = 0;
  let nodes = 0;
  const write = (part: string) => {
    bytes += Buffer.byteLength(part);
    if (bytes > MAX_CANONICAL_BYTES)
      throw new Error("Queue payload exceeds shadow limit");
    hash.update(part);
  };
  const encodeString = (value: string) => {
    if (Buffer.byteLength(value) > MAX_CANONICAL_BYTES - bytes)
      throw new Error("Queue payload exceeds shadow limit");
    return JSON.stringify(value);
  };
  const visit = (value: unknown, depth: number) => {
    if (++nodes > MAX_CANONICAL_NODES)
      throw new Error("Queue payload node count exceeds shadow limit");
    if (depth > MAX_CANONICAL_DEPTH)
      throw new Error("Queue payload nesting exceeds shadow limit");
    if (Array.isArray(value)) {
      write("[");
      for (let i = 0; i < value.length; i++) {
        if (i) write(",");
        visit(value[i], depth + 1);
      }
      write("]");
    } else if (value !== null && typeof value === "object") {
      write("{");
      const record = value as Record<string, unknown>;
      const keys = Object.keys(record);
      if (keys.length > MAX_CANONICAL_NODES - nodes)
        throw new Error("Queue payload node count exceeds shadow limit");
      keys.sort();
      for (let i = 0; i < keys.length; i++) {
        if (i) write(",");
        const key = keys[i]!;
        write(encodeString(key));
        write(":");
        visit(record[key], depth + 1);
      }
      write("}");
    } else {
      const encoded =
        typeof value === "string" ? encodeString(value) : JSON.stringify(value);
      if (encoded === undefined) throw new Error("Not a JSON value");
      write(encoded);
    }
  };
  try {
    visit(
      {
        version: VERSION,
        kind: KIND,
        text: prompt.text,
        payload: prompt.payload,
        modelId: prompt.modelId ?? null,
        reasoningEffort: prompt.reasoningEffort ?? null,
      },
      0,
    );
    return hash.digest("hex");
  } catch {
    return null;
  }
}

/** Admit into the existing queue and, for a selected shadow tenant only,
 * record the durable receipt in the same transaction. Lock order is always
 * authorized session SHARE -> chat row -> lazy journal head -> journal event.
 * Legacy paths only lock the chat row. No network/provider work.
 * The current queue response remains the legacy read projection, while the
 * receipt is stable even if the command has since been drained or removed. */
export async function admitQueuedPrompt(
  db: Pick<DrizzleClient, "transaction">,
  input: {
    chatId: string;
    userId: string;
    sessionId: string;
    prompt: QueuedPrompt;
    clientSuppliedId: boolean;
    shadowEnabled: boolean;
    /** Explicit isolated ingress-foundation integration only; unwired from HTTP. */
    ingressFence?: true;
  },
): Promise<QueueAdmissionOutcome> {
  const { chatId, userId, sessionId, prompt } = input;
  // Old clients without stable IDs retain legacy behavior; never advertise
  // idempotency evidence for commands that cannot identify a retry.
  const shadow = input.shadowEnabled && input.clientSuppliedId;
  if (shadow && !isBoundedContinuityId(prompt.id)) return { kind: "invalid" };
  const hash = shadow ? payloadHash(prompt) : undefined;
  if ((shadow && !hash) || (input.ingressFence && (!shadow || !hash)))
    return { kind: "invalid" };
  return db.transaction(async (tx) => {
    if (shadow) {
      // The existing session deletion path orders session before chat. Take
      // SHARE here, not after locking the chat, so deletion/reassignment
      // cannot interleave with a journal mutation or invert that lock order.
      const [ownedSession] = await tx
        .select({ id: sessions.id })
        .from(sessions)
        .where(and(eq(sessions.id, sessionId), eq(sessions.userId, userId)))
        .for("share");
      if (!ownedSession) return { kind: "not_found" };
    }
    const [row] = await tx
      .select({
        queuedPrompts: chats.queuedPrompts,
        sessionId: chats.sessionId,
      })
      .from(chats)
      .where(eq(chats.id, chatId))
      .limit(1)
      .for("update");
    if (!row || (shadow && row.sessionId !== sessionId))
      return { kind: "not_found" };
    if (input.ingressFence) {
      const [head] = await tx
        .select({
          tenantId: chatIngressAttemptHeads.tenantId,
          sessionId: chatIngressAttemptHeads.sessionId,
        })
        .from(chatIngressAttemptHeads)
        .where(eq(chatIngressAttemptHeads.chatId, chatId))
        .limit(1);
      if (!head || head.tenantId !== userId || head.sessionId !== sessionId)
        return { kind: "not_found" };
    }
    const queued = normalizeQueuedPrompts(row.queuedPrompts);
    if (shadow && hash) {
      const [prior] = await tx
        .select()
        .from(chatContinuityEvents)
        .where(
          and(
            eq(chatContinuityEvents.chatId, chatId),
            eq(chatContinuityEvents.kind, KIND),
            eq(chatContinuityEvents.commandId, prompt.id),
          ),
        )
        .limit(1);
      if (prior) {
        if (
          prior.tenantId !== userId ||
          prior.version !== VERSION ||
          prior.kind !== KIND ||
          prior.payloadHash !== hash ||
          prior.queueAfterCount === null
        )
          return { kind: "conflict" };
        return {
          kind: "accepted",
          queued,
          receipt: {
            commandId: prior.commandId,
            sequence: prior.sequence.toString(),
            queueAfterCount: prior.queueAfterCount,
          },
        };
      }
    }
    // Preserve an earlier queue receipt on replay, but never acquire new
    // queue provenance for a direct message identity. Both admissions hold
    // the same chat lock, including through rollback or commit.
    if (input.ingressFence) {
      const [direct] = await tx
        .select({ attemptId: chatIngressAttempts.attemptId })
        .from(chatIngressAttempts)
        .where(
          and(
            eq(chatIngressAttempts.chatId, chatId),
            eq(chatIngressAttempts.userMessageId, prompt.id),
          ),
        )
        .limit(1);
      if (direct) return { kind: "conflict" };
    }
    if (input.clientSuppliedId) {
      if (queued.some((item) => item.id === prompt.id))
        return { kind: "accepted", queued };
      const [consumed] = await tx
        .select({ id: chatMessages.id })
        .from(chatMessages)
        .where(
          and(
            eq(chatMessages.id, prompt.id),
            eq(chatMessages.chatId, chatId),
            eq(chatMessages.role, "user"),
          ),
        )
        .limit(1);
      if (consumed) return { kind: "accepted", queued };
    }
    if (queued.length >= MAX_QUEUED_PROMPTS) return { kind: "full" };
    const next = queued.some((item) => item.id === prompt.id)
      ? queued
      : [...queued, prompt];
    await tx
      .update(chats)
      .set({ queuedPrompts: next })
      .where(eq(chats.id, chatId));
    if (!shadow || !hash) return { kind: "accepted", queued: next };
    // The row lock prevents two same-chat transactions from allocating in
    // inverse commit order. Both head and append roll back with the queue.
    const sequence = await appendContinuityEvent(tx, {
      chatId,
      tenantId: userId,
      version: VERSION,
      kind: KIND,
      commandId: prompt.id,
      payloadHash: hash,
      queueAfterCount: next.length,
    });
    return {
      kind: "accepted",
      queued: next,
      receipt: {
        commandId: prompt.id,
        sequence,
        queueAfterCount: next.length,
      },
    };
  });
}
