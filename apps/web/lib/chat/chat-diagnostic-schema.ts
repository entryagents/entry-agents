import { z } from "zod";

export const MAX_DIAGNOSTIC_BODY_BYTES = 2_048;
export const MAX_DIAGNOSTIC_AGE_MS = 30 * 24 * 60 * 60 * 1_000;

export const chatDiagnosticEventType = z.enum([
  "stream-divergence",
  "stream-reconnect",
  "message-rollback",
  "snapshot-reconcile",
  "stream-error",
]);

const workflowRunId = z
  .string()
  .max(128)
  .regex(/^wrun_[A-Za-z0-9_-]+$/);
const ageMs = z.number().int().min(0).max(MAX_DIAGNOSTIC_AGE_MS);
const messageCount = z.number().int().min(0).max(100_000);
const commonDetails = z.object({
  serverUpdatedAt: z.iso.datetime({ offset: true }).nullable().optional(),
  clientRunId: workflowRunId.nullable().optional(),
  serverRunId: workflowRunId.nullable().optional(),
  lastChunkAgeMs: ageMs.nullable().optional(),
  lastUiChunkAgeMs: ageMs.nullable().optional(),
  isVisibilityRecovery: z.boolean().optional(),
});

const diagnosticDetails = {
  "stream-divergence": commonDetails.extend({
    progressSignal: z
      .enum(["checkpoint-revision", "legacy-timestamp"])
      .optional(),
    serverAssistantCheckpointRevision: z
      .number()
      .int()
      .min(0)
      .max(2147483647)
      .nullable()
      .optional(),
    reason: z
      .enum(["run-id-changed", "server-ahead-of-stream", "dead-socket"])
      .optional(),
  }),
  "stream-reconnect": commonDetails.extend({
    reason: z
      .enum([
        "run-id-changed",
        "server-ahead-of-stream",
        "dead-socket",
        "manual-retry",
        "transport-error",
        "visibility-recovery",
        "stalled-stream",
      ])
      .optional(),
    strategy: z.enum(["hard", "soft", "reconnect"]).optional(),
    automatic: z.boolean().optional(),
  }),
  "message-rollback": commonDetails.extend({
    reason: z
      .enum(["stale-snapshot", "stream-replay", "checkpoint-regression"])
      .optional(),
    localMessageCount: messageCount.optional(),
    serverMessageCount: messageCount.optional(),
  }),
  "snapshot-reconcile": commonDetails.extend({
    reason: z
      .enum([
        "visibility-recovery",
        "reconnect",
        "server-ahead-of-stream",
        "stream-finished",
        "passive-reconcile",
      ])
      .optional(),
    localMessageCount: messageCount.optional(),
    serverMessageCount: messageCount.optional(),
    applied: z.boolean().optional(),
  }),
  "stream-error": commonDetails.extend({
    reason: z
      .enum([
        "transport-error",
        "network-error",
        "decode-error",
        "provider-error",
        "unknown-error",
      ])
      .optional(),
    recoverable: z.boolean().optional(),
  }),
} as const;

const runIdField = { workflowRunId: workflowRunId.nullable().optional() };
export const diagnosticEventSchema = z.discriminatedUnion("eventType", [
  z.strictObject({
    eventType: z.literal("stream-divergence"),
    ...runIdField,
    details: diagnosticDetails["stream-divergence"].strict().optional(),
  }),
  z.strictObject({
    eventType: z.literal("stream-reconnect"),
    ...runIdField,
    details: diagnosticDetails["stream-reconnect"].strict().optional(),
  }),
  z.strictObject({
    eventType: z.literal("message-rollback"),
    ...runIdField,
    details: diagnosticDetails["message-rollback"].strict().optional(),
  }),
  z.strictObject({
    eventType: z.literal("snapshot-reconcile"),
    ...runIdField,
    details: diagnosticDetails["snapshot-reconcile"].strict().optional(),
  }),
  z.strictObject({
    eventType: z.literal("stream-error"),
    ...runIdField,
    details: diagnosticDetails["stream-error"].strict().optional(),
  }),
]);

/** Read-side safety for historical rows: omit arbitrary legacy fields rather
 * than exposing unbounded client-supplied text to the admin UI. */
export function sanitizeDiagnosticDetails(
  eventType: string,
  value: unknown,
): Record<string, unknown> {
  const event = chatDiagnosticEventType.safeParse(eventType);
  if (!event.success) return {};
  const parsed = diagnosticDetails[event.data].safeParse(value);
  return parsed.success ? parsed.data : {};
}

export type ChatDiagnosticEventType = z.infer<typeof chatDiagnosticEventType>;
export type ChatDiagnosticEvent = z.infer<typeof diagnosticEventSchema>;
export type ChatDiagnosticDetails = NonNullable<ChatDiagnosticEvent["details"]>;
