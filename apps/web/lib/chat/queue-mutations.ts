import { z } from "zod";

export const queueMutationSchema = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("edit"),
    id: z.string().min(1),
    expectedText: z.string(),
    text: z.string().trim().max(8_000),
  }),
  z.object({
    op: z.literal("reorder"),
    expectedIds: z.array(z.string()).max(20),
    orderedIds: z.array(z.string()).max(20),
  }),
  z.object({
    op: z.literal("steer"),
    id: z.string().min(1),
    expectedText: z.string(),
  }),
]);
export type QueueMutation = z.infer<typeof queueMutationSchema>;
export type QueuedPrompt = {
  id: string;
  text: string;
  payload: unknown;
  modelId?: string | null;
  reasoningEffort?: string | null;
  createdAt: string;
};
export type QueueMutationResult =
  | { ok: true; queued: QueuedPrompt[]; steeringText?: string }
  | { ok: false; queued: QueuedPrompt[]; error: string };
export function applyQueueMutation(
  current: QueuedPrompt[],
  mutation: QueueMutation,
  canSteer: boolean,
): QueueMutationResult {
  const conflict = (error: string): QueueMutationResult => ({
    ok: false,
    queued: current,
    error,
  });
  if (mutation.op === "reorder") {
    const ids = current.map((item) => item.id);
    if (
      JSON.stringify(ids) !== JSON.stringify(mutation.expectedIds) ||
      mutation.orderedIds.length !== ids.length ||
      new Set(mutation.orderedIds).size !== ids.length ||
      mutation.orderedIds.some((id) => !ids.includes(id))
    ) {
      return conflict("Queue changed. Refresh and try again.");
    }
    const byId = new Map(current.map((item) => [item.id, item]));
    return { ok: true, queued: mutation.orderedIds.map((id) => byId.get(id)!) };
  }
  const item = current.find((entry) => entry.id === mutation.id);
  if (!item || item.text !== mutation.expectedText) {
    return conflict("Queued prompt changed or already started.");
  }
  const payload = item.payload as {
    parts?: Array<{ type?: string }>;
    files?: unknown[];
    text?: string;
  };
  const nonText = Array.isArray(payload.parts)
    ? payload.parts.filter((p) => p.type !== "text")
    : [];
  if (mutation.op === "steer") {
    if (!canSteer)
      return conflict("No active run to steer; the prompt remains queued.");
    if (
      !item.text.trim() ||
      nonText.length ||
      (Array.isArray(payload.files) && payload.files.length)
    ) {
      return conflict(
        "Queue rich prompts with attachments instead of steering as text.",
      );
    }
    return {
      ok: true,
      queued: current.filter((entry) => entry.id !== item.id),
      steeringText: item.text,
    };
  }
  const text = mutation.text.trim();
  if (!text && !nonText.length && !payload.files?.length) {
    return conflict("Use Remove to discard an empty queued prompt.");
  }
  const nextPayload = Array.isArray(payload.parts)
    ? {
        ...payload,
        parts: [...(text ? [{ type: "text", text }] : []), ...nonText],
      }
    : { ...payload, text };
  return {
    ok: true,
    queued: current.map((entry) =>
      entry.id === item.id ? { ...entry, text, payload: nextPayload } : entry,
    ),
  };
}
