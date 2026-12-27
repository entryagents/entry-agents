/** Unwired compaction writer foundation. Injected DB only; no provider,
 * Workflow, runtime flag, or legacy-reader selection. */
import { createHash } from "node:crypto";
import { formatTokens } from "@entry-agents/shared/lib/tool-state";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import {
  decodeCheckpointSummary,
  encodeExactCheckpointSummary,
} from "@/lib/compact/helpers";
import type { ContinuityJournalTx } from "./continuity-journal";
import type { DrizzleClient } from "./client-impl";
import {
  chatCompactionAttempts,
  chatCompactionPublicationHeads,
  chatMessages,
  chats,
  compactionCheckpoints,
  compactionEvents,
  sessions,
  users,
} from "./schema";

type Db = Pick<DrizzleClient, "transaction">;
type Attempt = typeof chatCompactionAttempts.$inferSelect;
type Head = typeof chatCompactionPublicationHeads.$inferSelect;
export type CompactionScope = Readonly<{
  actorId: string;
  tenantId: string;
  sessionId: string;
  chatId: string;
}>;
export type CompactionRequest = Readonly<{
  kind: "manual" | "automatic";
  runId?: string;
  modelId: string;
  effort?: string | null;
  focus?: string;
}>;
type Control = Readonly<{
  scope: CompactionScope;
  attemptId: string;
  request: CompactionRequest;
}>;
type AttemptControl = Control & { attemptEpoch: string };
type Admission = Control & { commandId: string; newWorkAuthorized: boolean };
type ResultInput = Source &
  Readonly<{
    summaryText: string;
    preTokens: number;
    postTokens: number;
    contextWindow: number;
    threshold: number;
    compactedToolCalls: number;
    compactedAnonymousToolResults: number;
    resultAttested: boolean;
  }>;
type Status = Attempt["status"];
type Outcome =
  | Status
  | "not_found"
  | "invalid"
  | "blocked"
  | "busy"
  | "conflict"
  | "too_large"
  | "nothing_to_compact"
  | "already_compacted"
  | "receipt"
  | "reconcile_required"
  | "dispatch_granted";
type Response = Readonly<{
  outcome: Outcome;
  attemptId?: string;
  attemptEpoch?: string;
  status?: Status;
  sourceDigest?: string;
  prefixDigest?: string;
  sourceCount?: number;
  boundaryId?: string;
  boundaryCount?: number;
  baseGeneration?: string;
  checkpointId?: string;
  noticeId?: string;
  publishedGeneration?: string;
}>;
const MAX_ROWS = 1024;
const MAX_BYTES = 16 * 1024 * 1024;
const openStatuses = ["reserved", "dispatched", "unknown"] as const;
const activeStatuses = new Set(["queued", "running", "sleeping", "resuming"]);
const id = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  Buffer.byteLength(value) <= 256 &&
  !value.includes("\0");
const hash = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const exactScope = (a: Attempt, s: CompactionScope) =>
  a.actorId === s.actorId &&
  a.tenantId === s.tenantId &&
  a.sessionId === s.sessionId &&
  a.chatId === s.chatId;
const response = (a: Attempt, outcome: Outcome = a.status): Response => ({
  outcome,
  attemptId: a.attemptId,
  attemptEpoch: a.attemptEpoch,
  status: a.status,
  sourceDigest: a.sourceDigest,
  prefixDigest: a.prefixDigest,
  sourceCount: a.sourceCount,
  boundaryId: a.boundaryId,
  boundaryCount: a.boundaryCount,
  baseGeneration: a.baseGeneration.toString(),
  ...(a.checkpointId === null ? {} : { checkpointId: a.checkpointId }),
  ...(a.noticeId === null ? {} : { noticeId: a.noticeId }),
  ...(a.publishedGeneration === null
    ? {}
    : { publishedGeneration: a.publishedGeneration.toString() }),
});
function requestHash(request: CompactionRequest): string | null {
  if (
    !id(request.modelId) ||
    (request.effort != null && !id(request.effort)) ||
    (request.focus !== undefined &&
      (typeof request.focus !== "string" ||
        Buffer.byteLength(request.focus) > 4096)) ||
    (request.kind === "manual"
      ? request.runId !== undefined
      : request.kind !== "automatic" || !id(request.runId))
  )
    return null;
  return hash({
    kind: request.kind,
    runId: request.runId ?? null,
    modelId: request.modelId,
    effort: request.effort ?? null,
    focus: request.focus?.trim() ?? "",
  });
}

/** Authenticated actor and tenant are distinct. The caller must provide
 * trusted auth/eligibility before any live use. Recheck actual owner/admin
 * under stable user SHARE -> session SHARE -> chat UPDATE order. */
async function lockScope(tx: ContinuityJournalTx, scope: CompactionScope) {
  const actors = await tx
    .select({ id: users.id, isAdmin: users.isAdmin })
    .from(users)
    .where(inArray(users.id, [...new Set([scope.actorId, scope.tenantId])]))
    .orderBy(asc(users.id))
    .for("share");
  if (
    !actors.some((a) => a.id === scope.tenantId) ||
    !actors.some(
      (a) => a.id === scope.actorId && (a.id === scope.tenantId || a.isAdmin),
    )
  )
    return undefined;
  const [session] = await tx
    .select({
      id: sessions.id,
      kind: sessions.kind,
      status: sessions.status,
      readOnlyGithub: sessions.readOnlyGithub,
    })
    .from(sessions)
    .where(
      and(
        eq(sessions.id, scope.sessionId),
        eq(sessions.userId, scope.tenantId),
      ),
    )
    .for("share");
  if (!session) return undefined;
  const [chat] = await tx
    .select({
      sessionId: chats.sessionId,
      status: chats.status,
      activeStreamId: chats.activeStreamId,
      lastSettledStreamId: chats.lastSettledStreamId,
      runStatusUpdatedAt: sql<string | null>`${chats.runStatusUpdatedAt}::text`,
      modelId: chats.modelId,
      reasoningEffort: chats.reasoningEffort,
    })
    .from(chats)
    .where(eq(chats.id, scope.chatId))
    .for("update");
  if (!chat || chat.sessionId !== scope.sessionId) return undefined;
  return { session, chat };
}
type Locked = NonNullable<Awaited<ReturnType<typeof lockScope>>>;
function eligible(
  locked: Locked,
  scope: CompactionScope,
  request: CompactionRequest,
) {
  if (locked.session.status === "archived") return false;
  return request.kind === "manual"
    ? locked.session.kind === "interactive" &&
        !locked.session.readOnlyGithub &&
        locked.chat.activeStreamId === null &&
        !activeStatuses.has(locked.chat.status)
    : scope.actorId === scope.tenantId &&
        locked.chat.activeStreamId === request.runId &&
        ["running", "sleeping", "resuming"].includes(locked.chat.status);
}
const lifecycleDigest = (locked: Locked) =>
  hash({
    status: locked.chat.status,
    activeStreamId: locked.chat.activeStreamId,
    lastSettledStreamId: locked.chat.lastSettledStreamId,
    runStatusUpdatedAt: locked.chat.runStatusUpdatedAt,
    modelId: locked.chat.modelId,
    reasoningEffort: locked.chat.reasoningEffort,
  });

type Source = Readonly<{
  sourceDigest: string;
  prefixDigest: string;
  sourceCount: number;
  boundaryId: string;
  boundaryCount: number;
}>;
type SourceResult =
  | { kind: "ok"; source: Source }
  | { kind: "too_large" | "nothing_to_compact" | "conflict" };
/** Scoped bounded transcript identity only. Parent row lock blocks new FK
 * insert commits; NOWAIT row locks avoid legacy delete-before-chat cycle.
 * No message parts or metadata transferred to the adapter. Abandon oversized
 * or malformed source instead of certifying partial coverage. */
async function sourceSnapshot(
  tx: ContinuityJournalTx,
  chatId: string,
  kind: CompactionRequest["kind"],
): Promise<SourceResult> {
  const effectiveMetadata = sql`case when jsonb_typeof(${chatMessages.parts})='object'
      then coalesce(nullif(${chatMessages.parts}->'metadata','null'::jsonb),${chatMessages.metadata})
      else ${chatMessages.metadata} end`;
  const flag = sql`(${effectiveMetadata})->'isCompactionNotice'`;
  const rows = await tx
    .select({
      id: chatMessages.id,
      role: chatMessages.role,
      bytes:
        sql<number>`pg_column_size(${chatMessages.parts})+coalesce(pg_column_size(${chatMessages.metadata}),0)`.mapWith(
          Number,
        ),
      notice: sql<boolean>`coalesce(${flag}='true'::jsonb,false)`,
      malformed: sql<boolean>`coalesce(jsonb_typeof(${chatMessages.parts}) not in ('array','object'),true)
      or coalesce(jsonb_typeof(${flag}) not in ('boolean','null'),false)
      or coalesce(jsonb_typeof(${chatMessages.parts}->'id')='string' and ${chatMessages.parts}->>'id'<>${chatMessages.id},false)
      or coalesce(jsonb_typeof(${chatMessages.parts}->'role')='string' and ${chatMessages.parts}->>'role'<>${chatMessages.role},false)`,
    })
    .from(chatMessages)
    .where(eq(chatMessages.chatId, chatId))
    .orderBy(asc(chatMessages.createdAt), asc(chatMessages.id))
    .limit(MAX_ROWS + 1)
    .for("share", { noWait: true });
  if (
    rows.length > MAX_ROWS ||
    rows.reduce((sum, row) => sum + row.bytes, 0) > MAX_BYTES
  )
    return { kind: "too_large" };
  if (
    rows.some(
      (row) =>
        row.malformed ||
        !id(row.id) ||
        !(row.role === "user" || row.role === "assistant"),
    )
  )
    return { kind: "conflict" };
  const effective = rows.filter((row) => !row.notice);
  if (effective.length < 2) return { kind: "nothing_to_compact" };
  // pg_column_size may reflect compression. Bound text bytes before hashing;
  // neither length nor digest query returns content (decompression not free).
  const [size] = await tx
    .select({
      bytes:
        sql<number>`coalesce(sum(octet_length(${chatMessages.parts}::text)+coalesce(octet_length(${chatMessages.metadata}::text),0)),0)`.mapWith(
          Number,
        ),
    })
    .from(chatMessages)
    .where(eq(chatMessages.chatId, chatId));
  if (!size || size.bytes > MAX_BYTES) return { kind: "too_large" };
  const digests = await tx
    .select({
      id: chatMessages.id,
      digest: sql<string>`encode(sha256(convert_to(jsonb_build_array(${chatMessages.id},${chatMessages.role},${chatMessages.parts},${chatMessages.metadata},${chatMessages.createdAt})::text,'UTF8')),'hex')`,
    })
    .from(chatMessages)
    .where(eq(chatMessages.chatId, chatId))
    .orderBy(asc(chatMessages.createdAt), asc(chatMessages.id));
  if (
    digests.length !== rows.length ||
    digests.some((d, index) => d.id !== rows[index]?.id)
  )
    return { kind: "conflict" };
  const hashes = new Map(digests.map((d) => [d.id, d.digest]));
  const count =
    kind === "manual" && effective.length >= 6
      ? effective.length - 2
      : effective.length;
  const boundary = effective[count - 1];
  if (!boundary) return { kind: "conflict" };
  return {
    kind: "ok",
    source: {
      sourceDigest: hash(effective.map((row) => [row.id, hashes.get(row.id)])),
      prefixDigest: hash(
        effective.slice(0, count).map((row) => [row.id, hashes.get(row.id)]),
      ),
      sourceCount: effective.length,
      boundaryId: boundary.id,
      boundaryCount: count,
    },
  };
}

async function predecessor(
  tx: ContinuityJournalTx,
  chatId: string,
): Promise<string | null | undefined> {
  const latest = await tx
    .select({
      id: compactionCheckpoints.id,
      createdAt: compactionCheckpoints.createdAt,
    })
    .from(compactionCheckpoints)
    .where(eq(compactionCheckpoints.chatId, chatId))
    .orderBy(
      desc(compactionCheckpoints.createdAt),
      desc(compactionCheckpoints.id),
    )
    .limit(2);
  // Legacy reader orders by createdAt only; equal (even millisecond-rounded)
  // timestamps are conservatively ambiguous until the shared reader changes.
  if (
    latest[0] &&
    latest[1] &&
    latest[0].createdAt.getTime() === latest[1].createdAt.getTime()
  )
    return undefined;
  return latest[0]?.id ?? null;
}
const getHead = async (tx: ContinuityJournalTx, chatId: string) => {
  const [head] = await tx
    .select()
    .from(chatCompactionPublicationHeads)
    .where(eq(chatCompactionPublicationHeads.chatId, chatId));
  return head;
};
const getAttempt = async (
  tx: ContinuityJournalTx,
  chatId: string,
  attemptId: string,
) => {
  const [row] = await tx
    .select()
    .from(chatCompactionAttempts)
    .where(
      and(
        eq(chatCompactionAttempts.chatId, chatId),
        eq(chatCompactionAttempts.attemptId, attemptId),
      ),
    );
  return row;
};
async function setStatus(tx: ContinuityJournalTx, a: Attempt, status: Status) {
  const [updated] = await tx
    .update(chatCompactionAttempts)
    .set({ status })
    .where(
      and(
        eq(chatCompactionAttempts.chatId, a.chatId),
        eq(chatCompactionAttempts.attemptId, a.attemptId),
        eq(chatCompactionAttempts.status, a.status),
      ),
    )
    .returning();
  if (!updated) throw new Error("Compaction attempt status CAS failed");
  return updated;
}
async function stillCurrent(
  tx: ContinuityJournalTx,
  a: Attempt,
  head: Head,
  locked: Locked,
  scope: CompactionScope,
  request: CompactionRequest,
) {
  if (
    !eligible(locked, scope, request) ||
    head.generation !== a.baseGeneration ||
    lifecycleDigest(locked) !== a.lifecycleDigest ||
    (await predecessor(tx, a.chatId)) !== a.predecessorId
  )
    return false;
  const current = await sourceSnapshot(tx, a.chatId, a.kind);
  return (
    current.kind === "ok" &&
    current.source.sourceDigest === a.sourceDigest &&
    current.source.prefixDigest === a.prefixDigest &&
    current.source.sourceCount === a.sourceCount &&
    current.source.boundaryId === a.boundaryId &&
    current.source.boundaryCount === a.boundaryCount
  );
}
export async function reserveCompactionFoundation(
  db: Db,
  input: Admission,
): Promise<Response> {
  const reqHash = requestHash(input.request);
  if (
    !id(input.attemptId) ||
    !id(input.commandId) ||
    input.attemptId === input.commandId ||
    !reqHash
  )
    return { outcome: "invalid" };
  return db.transaction(async (tx) => {
    const locked = await lockScope(tx, input.scope);
    if (!locked) return { outcome: "not_found" };
    const [prior] = await tx
      .select()
      .from(chatCompactionAttempts)
      .where(
        and(
          eq(chatCompactionAttempts.chatId, input.scope.chatId),
          eq(chatCompactionAttempts.commandId, input.commandId),
        ),
      );
    if (prior) {
      if (!exactScope(prior, input.scope)) return { outcome: "not_found" };
      return prior.requestHash === reqHash
        ? response(prior, "receipt")
        : { outcome: "conflict" };
    }
    if (
      !input.newWorkAuthorized ||
      !eligible(locked, input.scope, input.request)
    )
      return { outcome: "blocked" };
    if (await getAttempt(tx, input.scope.chatId, input.attemptId))
      return { outcome: "conflict" };
    const [open] = await tx
      .select({ id: chatCompactionAttempts.attemptId })
      .from(chatCompactionAttempts)
      .where(
        and(
          eq(chatCompactionAttempts.chatId, input.scope.chatId),
          eq(chatCompactionAttempts.kind, input.request.kind),
          inArray(chatCompactionAttempts.status, [...openStatuses]),
          input.request.kind === "automatic"
            ? eq(chatCompactionAttempts.runId, input.request.runId!)
            : undefined,
        ),
      )
      .limit(1);
    if (open) return { outcome: "busy" };
    const result = await sourceSnapshot(
      tx,
      input.scope.chatId,
      input.request.kind,
    );
    if (result.kind !== "ok") return { outcome: result.kind };
    const prev = await predecessor(tx, input.scope.chatId);
    if (prev === undefined) return { outcome: "conflict" };
    // Same source and request with no focus: only an already published new
    // receipt proves exact identity. Legacy same-ID summaries never skip.
    if (
      input.request.kind === "manual" &&
      !input.request.focus?.trim() &&
      prev !== null
    ) {
      const [published] = await tx
        .select()
        .from(chatCompactionAttempts)
        .where(
          and(
            eq(chatCompactionAttempts.chatId, input.scope.chatId),
            eq(chatCompactionAttempts.checkpointId, prev),
            eq(chatCompactionAttempts.status, "published"),
            eq(chatCompactionAttempts.requestHash, reqHash),
            eq(chatCompactionAttempts.sourceDigest, result.source.sourceDigest),
          ),
        )
        .limit(1);
      if (published && exactScope(published, input.scope))
        return response(published, "already_compacted");
    }
    let head = await getHead(tx, input.scope.chatId);
    if (!head) {
      [head] = await tx
        .insert(chatCompactionPublicationHeads)
        .values({ chatId: input.scope.chatId })
        .returning();
      if (!head) throw new Error("Compaction head not created");
    }
    const [attempt] = await tx
      .insert(chatCompactionAttempts)
      .values({
        ...input.scope,
        attemptId: input.attemptId,
        commandId: input.commandId,
        kind: input.request.kind,
        runId: input.request.runId ?? null,
        requestHash: reqHash,
        ...result.source,
        lifecycleDigest: lifecycleDigest(locked),
        baseGeneration: head.generation,
        predecessorId: prev,
        status: "reserved",
      })
      .returning();
    if (!attempt) throw new Error("Compaction reservation not created");
    return response(attempt);
  });
}

async function controlScope(tx: ContinuityJournalTx, input: AttemptControl) {
  const locked = await lockScope(tx, input.scope);
  if (!locked) return { kind: "not_found" as const };
  const attempt = await getAttempt(tx, input.scope.chatId, input.attemptId);
  if (
    !attempt ||
    !exactScope(attempt, input.scope) ||
    attempt.attemptEpoch !== input.attemptEpoch
  )
    return { kind: "not_found" as const };
  if (attempt.requestHash !== requestHash(input.request))
    return { kind: "conflict" as const };
  const head = await getHead(tx, input.scope.chatId);
  if (!head) throw new Error("Compaction attempt head missing");
  return { kind: "ok" as const, locked, attempt, head };
}

/** One synthetic dispatch transition, never an actual provider call. */
export async function grantCompactionFoundationDispatch(
  db: Db,
  input: AttemptControl & { newWorkAuthorized: boolean },
): Promise<Response> {
  if (
    !id(input.attemptId) ||
    !id(input.attemptEpoch) ||
    !requestHash(input.request)
  )
    return { outcome: "invalid" };
  return db.transaction(async (tx) => {
    const control = await controlScope(tx, input);
    if (control.kind !== "ok") return { outcome: control.kind };
    const { attempt, head, locked } = control;
    if (attempt.status !== "reserved")
      return response(
        attempt,
        attempt.status === "dispatched" || attempt.status === "unknown"
          ? "reconcile_required"
          : "receipt",
      );
    if (
      !input.newWorkAuthorized ||
      !(await stillCurrent(
        tx,
        attempt,
        head,
        locked,
        input.scope,
        input.request,
      ))
    )
      return response(await setStatus(tx, attempt, "stale"));
    return response(
      await setStatus(tx, attempt, "dispatched"),
      "dispatch_granted",
    );
  });
}

/** Explicit abandoned pre-dispatch claim can safely terminate; once
 * dispatch was granted, an ambiguous effect is quarantined, never retried. */
export async function abandonUnstartedCompactionFoundation(
  db: Db,
  input: AttemptControl,
): Promise<Response> {
  if (
    !id(input.attemptId) ||
    !id(input.attemptEpoch) ||
    !requestHash(input.request)
  )
    return { outcome: "invalid" };
  return db.transaction(async (tx) => {
    const control = await controlScope(tx, input);
    if (control.kind !== "ok") return { outcome: control.kind };
    const a = control.attempt;
    if (a.status === "reserved")
      return response(await setStatus(tx, a, "cancelled"));
    return response(
      a,
      a.status === "dispatched" || a.status === "unknown"
        ? "reconcile_required"
        : "receipt",
    );
  });
}
export async function recordUnknownCompactionFoundation(
  db: Db,
  input: AttemptControl,
): Promise<Response> {
  if (
    !id(input.attemptId) ||
    !id(input.attemptEpoch) ||
    !requestHash(input.request)
  )
    return { outcome: "invalid" };
  return db.transaction(async (tx) => {
    const control = await controlScope(tx, input);
    if (control.kind !== "ok") return { outcome: control.kind };
    const a = control.attempt;
    if (a.status === "dispatched")
      return response(await setStatus(tx, a, "unknown"));
    return response(a, a.status === "reserved" ? "conflict" : "receipt");
  });
}

function resultHash(result: ResultInput): string | null {
  if (
    !result.resultAttested ||
    !/^[0-9a-f]{64}$/.test(result.sourceDigest) ||
    !/^[0-9a-f]{64}$/.test(result.prefixDigest) ||
    !id(result.boundaryId) ||
    !Number.isInteger(result.sourceCount) ||
    result.sourceCount < 2 ||
    result.sourceCount > MAX_ROWS ||
    !Number.isInteger(result.boundaryCount) ||
    result.boundaryCount < 1 ||
    result.boundaryCount > result.sourceCount ||
    typeof result.summaryText !== "string" ||
    !result.summaryText.trim() ||
    Buffer.byteLength(result.summaryText) > 32_768 ||
    ![
      result.preTokens,
      result.postTokens,
      result.contextWindow,
      result.compactedToolCalls,
      result.compactedAnonymousToolResults,
    ].every((n) => Number.isInteger(n) && n >= 0 && n <= 2147483647) ||
    result.postTokens >= result.preTokens ||
    result.contextWindow === 0 ||
    !Number.isFinite(result.threshold) ||
    result.threshold <= 0 ||
    result.threshold > 1
  )
    return null;
  return hash({
    summaryText: result.summaryText,
    sourceDigest: result.sourceDigest,
    prefixDigest: result.prefixDigest,
    sourceCount: result.sourceCount,
    boundaryId: result.boundaryId,
    boundaryCount: result.boundaryCount,
    preTokens: result.preTokens,
    postTokens: result.postTokens,
    contextWindow: result.contextWindow,
    threshold: result.threshold,
    compactedToolCalls: result.compactedToolCalls,
    compactedAnonymousToolResults: result.compactedAnonymousToolResults,
  });
}

/** Shared publication for a synthetic manual or exact run-owned automatic
 * result. Checkpoint + visible notice + telemetry + stable receipt + shared
 * head CAS in ONE transaction. No late result may overwrite newer state. */
export async function publishCompactionFoundation(
  db: Db,
  input: AttemptControl & { result: ResultInput },
): Promise<Response> {
  const outputHash = resultHash(input.result);
  if (
    !id(input.attemptId) ||
    !id(input.attemptEpoch) ||
    !requestHash(input.request) ||
    !outputHash ||
    (input.request.kind === "automatic" &&
      decodeCheckpointSummary(input.result.summaryText.trim()).exactBoundary)
  )
    return { outcome: "invalid" };
  return db.transaction(async (tx) => {
    const control = await controlScope(tx, input);
    if (control.kind !== "ok") return { outcome: control.kind };
    const { attempt, head, locked } = control;
    // Caller must attest the exact reservation source and summarized prefix;
    // a true boolean alone is not enough even in this isolated contract.
    if (
      input.result.sourceDigest !== attempt.sourceDigest ||
      input.result.prefixDigest !== attempt.prefixDigest ||
      input.result.sourceCount !== attempt.sourceCount ||
      input.result.boundaryId !== attempt.boundaryId ||
      input.result.boundaryCount !== attempt.boundaryCount
    )
      return { outcome: "conflict" };
    if (attempt.status === "published")
      return attempt.resultHash === outputHash
        ? response(attempt, "receipt")
        : { outcome: "conflict" };
    if (attempt.status !== "dispatched" && attempt.status !== "unknown")
      return response(
        attempt,
        attempt.status === "reserved" ? "conflict" : "receipt",
      );
    if (
      !(await stillCurrent(
        tx,
        attempt,
        head,
        locked,
        input.scope,
        input.request,
      ))
    )
      return response(await setStatus(tx, attempt, "stale"));
    const result = input.result;
    const key = hash([attempt.chatId, attempt.attemptId, attempt.attemptEpoch]);
    const checkpointId = `ckpt_fnd_${key}`,
      noticeId = `compact_fnd_${key}`;
    const [advanced] = await tx
      .update(chatCompactionPublicationHeads)
      .set({ generation: sql`${chatCompactionPublicationHeads.generation}+1` })
      .where(
        and(
          eq(chatCompactionPublicationHeads.chatId, head.chatId),
          eq(chatCompactionPublicationHeads.generation, head.generation),
        ),
      )
      .returning();
    if (!advanced) throw new Error("Compaction publication head CAS failed");
    const generation = advanced.generation;
    const summary =
      attempt.kind === "manual"
        ? encodeExactCheckpointSummary(result.summaryText)
        : result.summaryText;
    const [checkpoint] = await tx
      .insert(compactionCheckpoints)
      .values({
        id: checkpointId,
        chatId: attempt.chatId,
        sessionId: attempt.sessionId,
        summaryText: summary,
        compactedUpToMessageCount: attempt.boundaryCount,
        compactedUpToMessageId: attempt.boundaryId,
        preTokens: result.preTokens,
        postTokens: result.postTokens,
        createdAt: sql`clock_timestamp()`,
      })
      .returning({ id: compactionCheckpoints.id });
    if (!checkpoint)
      throw new Error("Compaction checkpoint insert not applied");
    // Legacy reader remains timestamp-based. Do not claim publication if
    // a clock reversal/tie makes our new row not uniquely latest there.
    if ((await predecessor(tx, attempt.chatId)) !== checkpointId)
      throw new Error("Ambiguous legacy checkpoint publication ordering");
    const notice = {
      id: noticeId,
      role: "assistant" as const,
      parts: [
        {
          type: "text",
          text: `Conversation compacted (${formatTokens(result.preTokens)} → ${formatTokens(result.postTokens)} tokens${attempt.kind === "automatic" ? " · automatic" : ""})`,
        },
      ],
      metadata: {
        isCompactionNotice: true,
        compactionMeta: {
          preTokens: result.preTokens,
          postTokens: result.postTokens,
        },
        lastStepUsage: {
          inputTokens: result.postTokens,
          outputTokens: 0,
          totalTokens: result.postTokens,
          inputTokenDetails: {
            noCacheTokens: result.postTokens,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
          },
          outputTokenDetails: { textTokens: 0, reasoningTokens: 0 },
        },
      },
    };
    const [message] = await tx
      .insert(chatMessages)
      .values({
        id: noticeId,
        chatId: attempt.chatId,
        role: "assistant",
        parts: notice,
      })
      .returning({ id: chatMessages.id });
    if (!message) throw new Error("Compaction notice insert not applied");
    const [event] = await tx
      .insert(compactionEvents)
      .values({
        id: `cmp_evt_${key}`,
        userId: attempt.actorId,
        chatId: attempt.chatId,
        sessionId: attempt.sessionId,
        modelId: input.request.modelId,
        preCompactTokens: result.preTokens,
        postCompactTokens: result.postTokens,
        contextWindowTokens: result.contextWindow,
        threshold: result.threshold,
        compactedToolCalls: result.compactedToolCalls,
        compactedAnonymousToolResults: result.compactedAnonymousToolResults,
      })
      .returning({ id: compactionEvents.id });
    if (!event) throw new Error("Compaction event insert not applied");
    const activityAt = new Date();
    const [chat] = await tx
      .update(chats)
      .set({
        assistantCheckpointRevision: sql`${chats.assistantCheckpointRevision}+1`,
        lastAssistantMessageAt: activityAt,
        updatedAt: activityAt,
      })
      .where(eq(chats.id, attempt.chatId))
      .returning({ id: chats.id });
    if (!chat) throw new Error("Compaction notice activity update not applied");
    const [published] = await tx
      .update(chatCompactionAttempts)
      .set({
        status: "published",
        resultHash: outputHash,
        checkpointId,
        noticeId,
        publishedGeneration: generation,
      })
      .where(
        and(
          eq(chatCompactionAttempts.chatId, attempt.chatId),
          eq(chatCompactionAttempts.attemptId, attempt.attemptId),
          eq(chatCompactionAttempts.status, attempt.status),
        ),
      )
      .returning();
    if (!published)
      throw new Error("Compaction publication receipt CAS failed");
    return response(published);
  });
}
