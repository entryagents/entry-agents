import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import { isKnownSandboxType, type SandboxState } from "@entry-agents/sandbox";
import { hasPersonalWorkspaceMarker } from "@entry-agents/sandbox/state.js";
import {
  and,
  desc,
  eq,
  inArray,
  isNull,
  isNotNull,
  ne,
  notLike,
  or,
  sql,
} from "drizzle-orm";
import { parseUtcTimestamp } from "@/lib/sessions/format-compact-age";
import {
  buildSessionStatusReconcilePatch,
  DEFAULT_SESSION_FAILURE_REASON,
} from "./session-status-reconcile";
import { db } from "./client";
import {
  appendTerminalSettlement,
  continuityPilotUserId,
  isBoundedContinuityId,
  lockContinuityPilotSession,
} from "./continuity-journal";
import {
  chatMessages,
  chatReads,
  chats,
  type NewChat,
  type NewChatMessage,
  type NewChatRead,
  type NewSession,
  type NewShare,
  sessions,
  type Session,
  sandboxAdmissions,
  users,
  shares,
} from "./schema";

/**
 * True when a run owns this chat: either the stream pointer is set, or the
 * lifecycle status says a run is live.
 *
 * `activeStreamId` stays in the disjunction purely as a rollout safety net.
 * Migration 0062 backfills nothing, so every pre-existing row reads
 * status='idle' -- without this, a turn already in flight when the deploy
 * lands would flip to "not streaming" mid-response. Once every active row
 * carries a real status the disjunct is redundant; it costs nothing.
 */
const activeStreamOrLiveStatusSql = sql<boolean>`(
  ${chats.status} <> 'cancelled'
  AND (
    ${chats.activeStreamId} IS NOT NULL
    OR ${chats.status} IN ('queued', 'running', 'sleeping', 'resuming')
  )
)`;

/**
 * Normalize a persisted sandbox state for the CURRENT provider set.
 *
 * Legacy rows are a fact of life here. The important behaviour is that a
 * session whose provider was REMOVED (vercel, boat, or the even older
 * "hybrid" label) must not be handed back as a usable state -- the
 * registry would throw `UnsupportedSandboxProviderError` at connect time
 * and the user is stuck in a permanent failure loop. Returning `null`
 * instead makes the caller treat the session as provisioned-but-empty, so
 * the next connect provisions a FRESH Modal sandbox (on a new volume) with
 * no dead handle to trip over. This is the migration path for the Modal
 * switch: no data copy, because the old workspace is on a provider we no
 * longer talk to.
 *
 * States belonging to a still-registered provider pass through untouched,
 * including all of their durable identity fields.
 */
export function normalizeLegacySandboxState(
  sandboxState: unknown,
): SandboxState | null | undefined {
  if (!sandboxState || typeof sandboxState !== "object") {
    return sandboxState as null | undefined;
  }

  // A reserved personal workspace may carry a malformed or retired
  // discriminator. Do not erase the marker and turn an uncertain workspace
  // into permission to provision an empty legacy replacement.
  if (hasPersonalWorkspaceMarker(sandboxState))
    return sandboxState as SandboxState;

  const state = sandboxState as Record<string, unknown>;
  const type = typeof state.type === "string" ? state.type : undefined;

  // Unregistered provider: drop the state so the session re-provisions
  // rather than failing to connect forever.
  if (type !== undefined && !isKnownSandboxType(type)) {
    return null;
  }

  return sandboxState as SandboxState;
}

function normalizeSessionRecord<T extends { sandboxState: unknown }>(
  session: T,
): T {
  return {
    ...session,
    sandboxState: normalizeLegacySandboxState(session.sandboxState) ?? null,
  };
}

export async function createSession(data: NewSession) {
  const [session] = await db.insert(sessions).values(data).returning();
  if (!session) {
    throw new Error("Failed to create session");
  }
  return normalizeSessionRecord(session);
}

interface CreateSessionWithInitialChatInput {
  session: NewSession;
  initialChat: Pick<NewChat, "id" | "title" | "modelId"> &
    Partial<Pick<NewChat, "reasoningEffort" | "status" | "runStatusUpdatedAt">>;
  initialMessage?: Omit<NewChatMessage, "chatId">;
}

/** Persist the accepted target rather than comparing mutable current session
 * state on retry. An auto-generated branch name is not part of the request;
 * all explicitly selected branch/model/provider/permission settings are. */
function initialSessionTargetHash(
  input: Pick<CreateSessionWithInitialChatInput, "session" | "initialChat">,
): string {
  const { session, initialChat } = input;
  return createHash("sha256")
    .update(
      JSON.stringify({
        projectId: session.projectId ?? null,
        repoOwner: session.repoOwner ?? null,
        repoName: session.repoName ?? null,
        isNewBranch: session.isNewBranch ?? false,
        branch: session.isNewBranch ? null : (session.branch ?? null),
        cloneUrl: session.cloneUrl ?? null,
        sandboxType: session.sandboxState?.type ?? null,
        vercelProjectId: session.vercelProjectId ?? null,
        vercelTeamId: session.vercelTeamId ?? null,
        autoCommitPushOverride: session.autoCommitPushOverride ?? null,
        autoCreatePrOverride: session.autoCreatePrOverride ?? null,
        permissionModeOverride: session.permissionModeOverride ?? null,
        globalSkillRefs: session.globalSkillRefs ?? [],
        modelId: initialChat.modelId ?? null,
        reasoningEffort: initialChat.reasoningEffort ?? null,
      }),
    )
    .digest("hex");
}

export async function createSessionWithInitialChat(
  input: CreateSessionWithInitialChatInput,
) {
  const targetHash = initialSessionTargetHash(input);
  try {
    return await db.transaction(async (tx) => {
      const [session] = await tx
        .insert(sessions)
        .values(input.session)
        .returning();
      if (!session) {
        throw new Error("Failed to create session");
      }

      const [chat] = await tx
        .insert(chats)
        .values({
          id: input.initialChat.id,
          sessionId: session.id,
          title: input.initialChat.title,
          modelId: input.initialChat.modelId,
          ...(input.initialChat.reasoningEffort !== undefined
            ? { reasoningEffort: input.initialChat.reasoningEffort }
            : {}),
          ...(input.initialChat.status !== undefined
            ? { status: input.initialChat.status }
            : {}),
          ...(input.initialChat.runStatusUpdatedAt !== undefined
            ? { runStatusUpdatedAt: input.initialChat.runStatusUpdatedAt }
            : {}),
        })
        .returning();
      if (!chat) {
        throw new Error("Failed to create chat");
      }

      if (input.initialMessage) {
        const [message] = await tx
          .insert(chatMessages)
          .values({
            ...input.initialMessage,
            // Server-owned receipt; survives later changes to branch/model.
            metadata: { initialSessionTargetHash: targetHash },
            chatId: chat.id,
          })
          .onConflictDoNothing({ target: chatMessages.id })
          .returning({ id: chatMessages.id });
        // A global message-id collision rolls back session+chat creation. Do
        // not commit a second empty session when the first POST lost its reply.
        if (!message) throw new Error("Initial message ID already exists");
      }

      return { session: normalizeSessionRecord(session), chat, created: true };
    });
  } catch (error) {
    if (!input.initialMessage) throw error;

    // The failed transaction is now rolled back. An initial-message retry
    // (or an ambiguous transaction commit) may already have the exact
    // original user message. Only return its own user's session, and only
    // when the submitted message and target match; never expose another
    // user's collision, or schedule a second paid workflow.
    const [existing] = await db
      .select({
        session: sessions,
        chat: chats,
        parts: chatMessages.parts,
        metadata: chatMessages.metadata,
      })
      .from(chatMessages)
      .innerJoin(chats, eq(chats.id, chatMessages.chatId))
      .innerJoin(sessions, eq(sessions.id, chats.sessionId))
      .where(
        and(
          eq(chatMessages.id, input.initialMessage.id),
          eq(chatMessages.role, "user"),
          eq(sessions.userId, input.session.userId),
        ),
      )
      .limit(1)
      .catch(() => []);
    if (
      existing &&
      isDeepStrictEqual(existing.parts, input.initialMessage.parts) &&
      // Only reuse a previously accepted target. Legacy rows lack an
      // immutable receipt; fail closed rather than misidentify a replay.
      existing.metadata !== null &&
      typeof existing.metadata === "object" &&
      "initialSessionTargetHash" in existing.metadata &&
      existing.metadata.initialSessionTargetHash === targetHash
    ) {
      return {
        session: normalizeSessionRecord(existing.session),
        chat: existing.chat,
        created: false,
      };
    }
    throw error;
  }
}

export type SessionWithoutCachedDiff = Omit<Session, "cachedDiff">;

export function getSessionById(
  sessionId: string,
  options: { omitCachedDiff: true },
): Promise<SessionWithoutCachedDiff | undefined>;
export function getSessionById(
  sessionId: string,
  options?: { omitCachedDiff?: false },
): Promise<Session | undefined>;
export async function getSessionById(
  sessionId: string,
  options?: { omitCachedDiff?: boolean },
): Promise<SessionWithoutCachedDiff | Session | undefined> {
  // Ownership and polling do not need a potentially multi-MB Git diff.
  // Leave full reads intact for initial hydration and the dedicated diff API.
  if (options?.omitCachedDiff) {
    const row = await db.query.sessions.findFirst({
      columns: { cachedDiff: false },
      where: eq(sessions.id, sessionId),
    });
    return row ? normalizeSessionRecord(row) : undefined;
  }
  const session = await db.query.sessions.findFirst({
    where: eq(sessions.id, sessionId),
  });

  return session ? normalizeSessionRecord(session) : session;
}

export type SessionRecord = NonNullable<
  Awaited<ReturnType<typeof getSessionById>>
>;

/**
 * Batch variant of getSessionById, for callers that already hold a set of
 * ids (e.g. drive cleanup reconciling Vercel drives against sessions).
 * Missing ids are simply absent from the result.
 */
export async function getSessionByIds(sessionIds: string[]) {
  if (sessionIds.length === 0) {
    return [];
  }

  const rows = await db.query.sessions.findMany({
    where: inArray(sessions.id, sessionIds),
  });

  return rows.map(normalizeSessionRecord);
}

export async function getShareById(shareId: string) {
  return db.query.shares.findFirst({
    where: eq(shares.id, shareId),
  });
}

export async function getShareByChatId(chatId: string) {
  return db.query.shares.findFirst({
    where: eq(shares.chatId, chatId),
  });
}

export async function createShareIfNotExists(data: NewShare) {
  const [share] = await db
    .insert(shares)
    .values(data)
    .onConflictDoNothing({ target: shares.chatId })
    .returning();

  if (share) {
    return share;
  }

  return getShareByChatId(data.chatId);
}

export async function deleteShareByChatId(chatId: string) {
  await db.delete(shares).where(eq(shares.chatId, chatId));
}

export async function getSessionsByUserId(
  userId: string,
  options?: { includeAllKinds?: boolean },
) {
  const records = await db.query.sessions.findMany({
    // The callers check workspace sharing, lifecycle and capacity.
    // Preserve every session, including legacy aliases, but omit file content.
    columns: { cachedDiff: false },
    where: options?.includeAllKinds
      ? eq(sessions.userId, userId)
      : and(eq(sessions.userId, userId), eq(sessions.kind, "interactive")),
    orderBy: [desc(sessions.createdAt)],
  });

  return records.map((session) => normalizeSessionRecord(session));
}

export async function countSessionsByUserId(userId: string): Promise<number> {
  const [result] = await db
    .select({ count: sql<number>`COUNT(*)::int` })
    .from(sessions)
    .where(eq(sessions.userId, userId));

  return result?.count ?? 0;
}

export async function countUserMessagesByUserId(
  userId: string,
): Promise<number> {
  const [result] = await db
    .select({ count: sql<number>`COUNT(*)::int` })
    .from(chatMessages)
    .innerJoin(chats, eq(chats.id, chatMessages.chatId))
    .innerJoin(sessions, eq(sessions.id, chats.sessionId))
    .where(and(eq(sessions.userId, userId), eq(chatMessages.role, "user")));

  return result?.count ?? 0;
}

type SessionSidebarFields = Pick<
  typeof sessions.$inferSelect,
  | "id"
  | "projectId"
  | "kind"
  | "title"
  | "status"
  | "repoOwner"
  | "repoName"
  | "branch"
  | "linesAdded"
  | "linesRemoved"
  | "prNumber"
  | "prStatus"
  | "createdAt"
>;

export type SessionWithUnread = SessionSidebarFields & {
  hasUnread: boolean;
  hasStreaming: boolean;
  latestChatId: string | null;
  lastActivityAt: Date;
};

type GetSessionsWithUnreadByUserIdOptions = {
  status?: "all" | "active" | "archived";
  excludeDesktop?: boolean;
  limit?: number;
  offset?: number;
};

/**
 * Returns interactive sessions for a user, each annotated with a `hasUnread` flag
 * that is true when any chat in the session has unread assistant messages.
 *
 * The sidebar only needs lightweight fields, so we intentionally avoid
 * selecting heavyweight JSON columns like `sandboxState` and `cachedDiff`.
 */
export async function getSessionsWithUnreadByUserId(
  userId: string,
  options?: GetSessionsWithUnreadByUserIdOptions,
): Promise<SessionWithUnread[]> {
  const status = options?.status ?? "all";
  const statusFilter =
    status === "active"
      ? ne(sessions.status, "archived")
      : status === "archived"
        ? eq(sessions.status, "archived")
        : undefined;

  const userScope = and(
    eq(sessions.userId, userId),
    eq(sessions.kind, "interactive"),
    options?.excludeDesktop ? notLike(sessions.id, "desktop-%") : undefined,
  );

  const baseQuery = db
    .select({
      id: sessions.id,
      projectId: sessions.projectId,
      kind: sessions.kind,
      title: sessions.title,
      status: sessions.status,
      repoOwner: sessions.repoOwner,
      repoName: sessions.repoName,
      branch: sessions.branch,
      linesAdded: sessions.linesAdded,
      linesRemoved: sessions.linesRemoved,
      prNumber: sessions.prNumber,
      prStatus: sessions.prStatus,
      createdAt: sessions.createdAt,
      lastActivityAt: sql<Date>`COALESCE(MAX(${chats.updatedAt}), ${sessions.createdAt})`,
      hasUnread: sql<boolean>`COALESCE(BOOL_OR(
        CASE
          WHEN ${chats.lastAssistantMessageAt} IS NULL THEN false
          WHEN ${chatReads.lastReadAt} IS NULL THEN true
          WHEN ${chats.lastAssistantMessageAt} > ${chatReads.lastReadAt} THEN true
          ELSE false
        END
      ), false)`,
      hasStreaming: sql<boolean>`COALESCE(BOOL_OR(${activeStreamOrLiveStatusSql}), false)`,
      latestChatId: sql<string | null>`(
        ARRAY_AGG(${chats.id} ORDER BY ${chats.updatedAt} DESC, ${chats.createdAt} DESC)
        FILTER (WHERE ${chats.id} IS NOT NULL)
      )[1]`,
    })
    .from(sessions)
    .leftJoin(chats, eq(chats.sessionId, sessions.id))
    .leftJoin(
      chatReads,
      and(eq(chatReads.chatId, chats.id), eq(chatReads.userId, userId)),
    )
    .where(statusFilter ? and(userScope, statusFilter) : userScope)
    .groupBy(sessions.id)
    .orderBy(desc(sessions.createdAt));

  const withOffset =
    typeof options?.offset === "number" && options.offset > 0
      ? baseQuery.offset(options.offset)
      : baseQuery;

  const rows =
    typeof options?.limit === "number"
      ? await withOffset.limit(options.limit)
      : await withOffset;

  return rows.map((row) => ({
    ...row,
    lastActivityAt: parseUtcTimestamp(row.lastActivityAt) ?? row.createdAt,
  }));
}

/**
 * Finds non-Boxd sessions stuck in the "half-archived" state a dropped background
 * job can leave behind: status flipped to "archived" but the sandbox-stop
 * finalization (see lib/sandbox/archive-sandbox-kick.ts) never completed,
 * so lifecycleState never reached "archived" and sandboxState never got
 * cleared. Left alone these 409 forever on every unarchive attempt (see
 * the incident this backstops -- session "Manila" got stuck this way on
 * 2026-08-14 when its finalize workflow apparently never ran).
 *
 * Only returns sessions that have been in this state for at least
 * `minStuckMs` so we don't race a finalize that's still legitimately in
 * flight.
 */
export async function getStuckArchivedSessions(minStuckMs = 5 * 60 * 1000) {
  const staleBefore = new Date(Date.now() - minStuckMs);
  return db
    .select({ id: sessions.id })
    .from(sessions)
    .where(
      and(
        eq(sessions.status, "archived"),
        isNull(sessions.snapshotUrl),
        sql`${sessions.sandboxState} IS NOT NULL`,
        // Boxd archives may legitimately retain a reference while verified
        // deletion is gated. Re-kicking generic finalization cannot prove
        // a current R2 backup; report these separately, never auto-delete.
        sql`(${sessions.sandboxState}->>'type') IS DISTINCT FROM 'boxd'`,
        ne(sessions.lifecycleState, "archived"),
        sql`${sessions.updatedAt} < ${staleBefore.toISOString()}`,
      ),
    );
}

/**
 * Metadata only: distinct known physical Boxd IDs referenced by archived
 * sessions, irrespective of lifecycle or legacy snapshot metadata.
 * A reference is not proof of provider existence, active usage, exclusivity,
 * or a valid backup. A name-only reference is not a verified machine ID.
 */
export async function getRetainedArchivedBoxdMachineCount(): Promise<number> {
  const [result] = await db
    .select({
      count: sql<number>`COUNT(DISTINCT ${sessions.sandboxState}->>'machineId')::int`,
    })
    .from(sessions)
    .where(
      and(
        eq(sessions.status, "archived"),
        sql`${sessions.sandboxState}->>'type' = 'boxd'`,
        sql`jsonb_typeof(${sessions.sandboxState}->'machineId') = 'string'`,
        sql`NULLIF(btrim(${sessions.sandboxState}->>'machineId'), '') IS NOT NULL`,
      ),
    );
  return result?.count ?? 0;
}

/**
 * Read-only diagnostic, never admission or cleanup authority. Counts distinct
 * machine IDs having at least one overdue, apparently idle, unscheduled active
 * session reference. An alias may still be busy; the count neither establishes
 * provider existence nor implies that any handle is safe to clear.
 * Use the explicit recorded deadline only, so unknown deadlines stay unknown.
 */
export async function getOverdueRetainedBoxdMachineCount(
  userId?: string,
  now = new Date(),
): Promise<number> {
  const [result] = await db
    .select({
      count: sql<number>`COUNT(DISTINCT ${sessions.sandboxState}->>'machineId')::int`,
    })
    .from(sessions)
    .where(
      and(
        userId === undefined ? undefined : eq(sessions.userId, userId),
        eq(sessions.lifecycleState, "active"),
        ne(sessions.status, "archived"),
        sql`${sessions.sandboxState}->>'type' = 'boxd'`,
        sql`jsonb_typeof(${sessions.sandboxState}->'machineId') = 'string'`,
        sql`NULLIF(btrim(${sessions.sandboxState}->>'machineId'), '') IS NOT NULL`,
        sql`${sessions.hibernateAfter} <= ${now.toISOString()}`,
        isNull(sessions.lifecycleRunId),
        isNull(sessions.activeSandboxCommand),
        isNull(sessions.sandboxProvisioningRunId),
        sql`NOT EXISTS (
          SELECT 1 FROM ${chats}
          WHERE ${chats.sessionId} = ${sessions.id}
          AND (
            ${chats.activeStreamId} IS NOT NULL
            OR ${chats.status} IN ('queued', 'running', 'sleeping', 'resuming')
          )
        )`,
        sql`NOT EXISTS (
          SELECT 1 FROM ${sandboxAdmissions}
          WHERE ${sandboxAdmissions.sessionId} = ${sessions.id}
        )`,
      ),
    );
  return result?.count ?? 0;
}

export async function getArchivedSessionCountByUserId(
  userId: string,
  options?: Pick<GetSessionsWithUnreadByUserIdOptions, "excludeDesktop">,
): Promise<number> {
  const [result] = await db
    .select({ count: sql<number>`COUNT(*)::int` })
    .from(sessions)
    .where(
      and(
        eq(sessions.userId, userId),
        eq(sessions.kind, "interactive"),
        options?.excludeDesktop ? notLike(sessions.id, "desktop-%") : undefined,
        eq(sessions.status, "archived"),
      ),
    );

  return result?.count ?? 0;
}

/**
 * Returns a Set of all session titles for a given user.
 * Used to avoid duplicate random city names when creating new sessions.
 */
export async function getUsedSessionTitles(
  userId: string,
): Promise<Set<string>> {
  const rows = await db
    .select({ title: sessions.title })
    .from(sessions)
    .where(eq(sessions.userId, userId));
  return new Set(rows.map((r) => r.title));
}

export async function updateSession(
  sessionId: string,
  data: Partial<Omit<NewSession, "id" | "userId" | "createdAt">>,
) {
  const [session] = await db
    .update(sessions)
    .set({ ...data, updatedAt: new Date() })
    .where(
      and(
        eq(sessions.id, sessionId),
        "sandboxState" in data ||
          "lifecycleState" in data ||
          "lifecycleRunId" in data ||
          "snapshotUrl" in data ||
          "snapshotSizeBytes" in data ||
          "snapshotCreatedAt" in data
          ? or(
              isNull(sessions.lifecycleRunId),
              notLike(sessions.lifecycleRunId, "verified-cleanup:delete:%"),
            )
          : undefined,
      ),
    )
    .returning();

  return session ? normalizeSessionRecord(session) : session;
}

/** Activity on an observed physical workspace must not renew a stale
 * reference, superseded stream, or workspace currently owned by cleanup. */
export async function touchVerifiedWorkspaceDemand(params: {
  sessionId: string;
  userId: string;
  chatId: string;
  workflowRunId: string;
  machineId: string;
  machineName: string;
  lifecycleVersion: number;
}): Promise<boolean> {
  if (!params.machineId || !params.machineName) return false;
  const now = new Date();
  const [row] = await db
    .update(sessions)
    .set({ lastActivityAt: now, updatedAt: now })
    .where(
      and(
        eq(sessions.id, params.sessionId),
        eq(sessions.userId, params.userId),
        eq(sessions.lifecycleVersion, params.lifecycleVersion),
        ne(sessions.status, "archived"),
        or(
          isNull(sessions.lifecycleState),
          eq(sessions.lifecycleState, "active"),
        ),
        or(
          isNull(sessions.lifecycleRunId),
          notLike(sessions.lifecycleRunId, "verified-cleanup:%"),
        ),
        sql`${sessions.sandboxState}->>'type' = 'boxd'`,
        sql`jsonb_typeof(${sessions.sandboxState}->'machineId') = 'string'`,
        sql`jsonb_typeof(${sessions.sandboxState}->'machineName') = 'string'`,
        sql`${sessions.sandboxState}->>'machineId' = ${params.machineId}`,
        sql`${sessions.sandboxState}->>'machineName' = ${params.machineName}`,
        sql`exists (select 1 from ${chats}
        where ${chats.id} = ${params.chatId}
          and ${chats.sessionId} = ${sessions.id}
          and ${chats.activeStreamId} = ${params.workflowRunId}
          and ${chats.status} is distinct from 'cancelled')`,
      ),
    )
    .returning({ id: sessions.id });
  return Boolean(row);
}

/** Boxd's durable machine identity must survive archive/unarchive.
 * Compare against the current row so a verified cleanup claim cannot be
 * overwritten by a delayed request after the initial ownership check.
 */
export async function unarchiveBoxdSession(
  sessionId: string,
  data: Partial<
    Omit<NewSession, "id" | "userId" | "createdAt" | "sandboxState">
  >,
) {
  // Omit alone is compile-time; defend the durable provider handle even
  // if a future internal caller passes an object with extra JSON fields.
  const { sandboxState: _preservedSandboxState, ...patch } =
    data as Partial<NewSession>;
  const [session] = await db
    .update(sessions)
    .set({
      ...patch,
      status: "running",
      lifecycleState: null,
      lifecycleError: null,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(sessions.id, sessionId),
        eq(sessions.status, "archived"),
        sql`${sessions.sandboxState}->>'type' = 'boxd'`,
        or(
          isNull(sessions.lifecycleState),
          ne(sessions.lifecycleState, "hibernating"),
        ),
        or(
          isNull(sessions.lifecycleRunId),
          notLike(sessions.lifecycleRunId, "verified-cleanup:%"),
        ),
      ),
    )
    .returning();
  return session ? normalizeSessionRecord(session) : session;
}

export async function updateSessionIfNotArchived(
  sessionId: string,
  data: Partial<Omit<NewSession, "id" | "userId" | "createdAt">>,
) {
  const [session] = await db
    .update(sessions)
    .set({ ...data, updatedAt: new Date() })
    .where(
      and(
        eq(sessions.id, sessionId),
        ne(sessions.status, "archived"),
        or(
          isNull(sessions.lifecycleState),
          ne(sessions.lifecycleState, "archived"),
        ),
      ),
    )
    .returning();

  return session ? normalizeSessionRecord(session) : session;
}

/** A provider result does not authorize overwriting a newer workspace lease.
 * Compare the exact row observed before the snapshot request's provider IO.
 */
export async function publishSnapshotRestoreIfUnchanged(
  expected: SessionWithoutCachedDiff,
  data: Partial<Omit<NewSession, "id" | "userId" | "createdAt">>,
  options?: { requireUnclaimed?: boolean },
) {
  // The unavailable-snapshot cleanup clears resume state and lifecycleRunId.
  // Never use it to retire a retained owner, even if that owner is unchanged.
  if (
    options?.requireUnclaimed &&
    (expected.lifecycleRunId !== null ||
      expected.sandboxProvisioningRunId !== null)
  )
    return undefined;
  const [session] = await db
    .update(sessions)
    .set({ ...data, updatedAt: new Date() })
    .where(
      and(
        eq(sessions.id, expected.id),
        eq(sessions.userId, expected.userId),
        ne(sessions.status, "archived"),
        // Preserve updateSession's hard fence for already-dispatched deletes.
        or(
          isNull(sessions.lifecycleRunId),
          notLike(sessions.lifecycleRunId, "verified-cleanup:delete:%"),
        ),
        eq(sessions.lifecycleVersion, expected.lifecycleVersion),
        expected.lifecycleRunId === null
          ? isNull(sessions.lifecycleRunId)
          : eq(sessions.lifecycleRunId, expected.lifecycleRunId),
        expected.sandboxProvisioningRunId === null
          ? isNull(sessions.sandboxProvisioningRunId)
          : eq(
              sessions.sandboxProvisioningRunId,
              expected.sandboxProvisioningRunId,
            ),
        expected.lifecycleState === null
          ? isNull(sessions.lifecycleState)
          : eq(sessions.lifecycleState, expected.lifecycleState),
        expected.sandboxState === null
          ? isNull(sessions.sandboxState)
          : eq(sessions.sandboxState, expected.sandboxState),
        expected.snapshotUrl === null
          ? isNull(sessions.snapshotUrl)
          : eq(sessions.snapshotUrl, expected.snapshotUrl),
        expected.snapshotCreatedAt === null
          ? isNull(sessions.snapshotCreatedAt)
          : sql`date_trunc('milliseconds', ${sessions.snapshotCreatedAt}) = ${expected.snapshotCreatedAt.toISOString()}::timestamp`,
        expected.snapshotSizeBytes === null
          ? isNull(sessions.snapshotSizeBytes)
          : eq(sessions.snapshotSizeBytes, expected.snapshotSizeBytes),
      ),
    )
    .returning();
  return session ? normalizeSessionRecord(session) : session;
}

/**
 * Atomically claims the session lifecycle lease when no run is currently
 * recorded. Returns true when the claim succeeds.
 */
export type BoxdLifecycleClaimScope = {
  userId: string;
  machineId: string;
  lifecycleVersion: number;
};
export async function claimSessionLifecycleRunId(
  sessionId: string,
  runId: string,
  boxdScope?: BoxdLifecycleClaimScope,
) {
  const [updated] = await db
    .update(sessions)
    .set({ lifecycleRunId: runId, updatedAt: new Date() })
    .where(
      and(
        eq(sessions.id, sessionId),
        isNull(sessions.lifecycleRunId),
        boxdScope
          ? and(
              eq(sessions.userId, boxdScope.userId),
              ne(sessions.status, "archived"),
              eq(sessions.lifecycleState, "active"),
              eq(sessions.lifecycleVersion, boxdScope.lifecycleVersion),
              sql`${sessions.sandboxState}->>'type'='boxd'`,
              sql`${sessions.sandboxState}->>'machineId'=${boxdScope.machineId}`,
            )
          : undefined,
      ),
    )
    .returning({ id: sessions.id });

  return Boolean(updated);
}

/**
 * Relinquish a Boxd lifecycle lease only while the exact observed live chat
 * still owns its stream. Session-before-chat is the terminal settlement lock
 * order. A finish that already cleared the stream leaves this lifecycle
 * owner in place; a later finish clears its stream after this commit.
 */
export async function deferBoxdLifecycleWhileStreamOwned(
  sessionId: string,
  runId: string,
  scope: BoxdLifecycleClaimScope,
  witness: { chatId: string; streamId: string },
): Promise<boolean> {
  if (!runId.startsWith("lifecycle-boxd-v2:") || !witness.streamId)
    return false;

  return db.transaction(async (tx) => {
    const owner = and(
      eq(sessions.id, sessionId),
      eq(sessions.userId, scope.userId),
      eq(sessions.lifecycleRunId, runId),
      eq(sessions.lifecycleVersion, scope.lifecycleVersion),
      eq(sessions.lifecycleState, "active"),
      ne(sessions.status, "archived"),
      sql`${sessions.sandboxState}->>'type'='boxd'`,
      sql`${sessions.sandboxState}->>'machineId'=${scope.machineId}`,
    );
    const [current] = await tx
      .select({ id: sessions.id })
      .from(sessions)
      .where(owner)
      .for("update");
    if (!current) return false;

    const [active] = await tx
      .select({ id: chats.id })
      .from(chats)
      .where(
        and(
          eq(chats.id, witness.chatId),
          eq(chats.sessionId, sessionId),
          eq(chats.activeStreamId, witness.streamId),
          ne(chats.status, "cancelled"),
        ),
      )
      .for("update");
    if (!active) return false;

    const [released] = await tx
      .update(sessions)
      .set({ lifecycleRunId: null, updatedAt: new Date() })
      .where(owner)
      .returning({ id: sessions.id });
    return Boolean(released);
  });
}

export async function clearSessionLifecycleRunIdIfOwned(
  sessionId: string,
  runId: string,
): Promise<boolean> {
  const [updated] = await db
    .update(sessions)
    .set({ lifecycleRunId: null, updatedAt: new Date() })
    .where(and(eq(sessions.id, sessionId), eq(sessions.lifecycleRunId, runId)))
    .returning({ id: sessions.id });
  return Boolean(updated);
}

/**
 * Atomically claims the session sandbox provisioning lease when no run is
 * currently recorded. Returns true when the claim succeeds.
 */
/**
 * Atomically claims the sandbox migration transition for the workflow run
 * that owns the session lifecycle lease. Only an active session whose
 * lifecycle lease still belongs to this run may transition to migrating.
 * This closes the read-then-write race where two workers could both observe
 * an active session and start competing pack/create/restore migrations.
 */
export async function claimSessionSandboxMigration(
  sessionId: string,
  runId: string,
) {
  const [updated] = await db
    .update(sessions)
    .set({
      lifecycleState: "migrating",
      lifecycleError: null,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(sessions.id, sessionId),
        ne(sessions.status, "archived"),
        eq(sessions.lifecycleState, "active"),
        eq(sessions.lifecycleRunId, runId),
      ),
    )
    .returning({ id: sessions.id });

  return Boolean(updated);
}

export async function claimSessionSandboxProvisioningRunId(
  sessionId: string,
  runId: string,
  expectedUpdatedAt?: Date,
) {
  const [updated] = await db
    .update(sessions)
    .set({
      sandboxProvisioningRunId: runId,
      lifecycleState: "provisioning",
      lifecycleError: null,
      // Keep successive ownership updates distinguishable at JS Date precision.
      updatedAt: sql`GREATEST(clock_timestamp()::timestamp, ${sessions.updatedAt} + interval '1 millisecond')`,
    })
    .where(
      and(
        eq(sessions.id, sessionId),
        isNull(sessions.sandboxProvisioningRunId),
        ne(sessions.status, "archived"),
        // PostgreSQL defaults have microsecond precision; JS Dates do not.
        ...(expectedUpdatedAt
          ? [
              sql`date_trunc('milliseconds', ${sessions.updatedAt}) = ${expectedUpdatedAt.toISOString()}::timestamp`,
            ]
          : []),
        or(
          isNull(sessions.lifecycleState),
          and(
            ne(sessions.lifecycleState, "hibernating"),
            ne(sessions.lifecycleState, "migrating"),
            ne(sessions.lifecycleState, "archived"),
          ),
        ),
      ),
    )
    .returning({ id: sessions.id });

  return Boolean(updated);
}

/** Store a blocked terminal result and relinquish only this workflow's claim
 * atomically, so a late failed attempt cannot overwrite a new owner. */
export async function failSessionSandboxProvisioningRunIfOwned(
  sessionId: string,
  runId: string,
  message: string,
  expected: Pick<SessionRecord, "lifecycleVersion" | "lifecycleRunId">,
) {
  const [updated] = await db
    .update(sessions)
    .set({
      lifecycleState: "failed",
      lifecycleError: message,
      sandboxProvisioningRunId: null,
      // Keep successive ownership updates distinguishable at JS Date precision.
      updatedAt: sql`GREATEST(clock_timestamp()::timestamp, ${sessions.updatedAt} + interval '1 millisecond')`,
    })
    .where(
      and(
        eq(sessions.id, sessionId),
        eq(sessions.sandboxProvisioningRunId, runId),
        eq(sessions.lifecycleVersion, expected.lifecycleVersion),
        expected.lifecycleRunId === null
          ? isNull(sessions.lifecycleRunId)
          : eq(sessions.lifecycleRunId, expected.lifecycleRunId),
        eq(sessions.lifecycleState, "provisioning"),
        ne(sessions.status, "archived"),
      ),
    )
    .returning({ id: sessions.id });
  return Boolean(updated);
}

export async function clearSessionSandboxProvisioningRunIdIfOwned(
  sessionId: string,
  runId: string,
  archivedOnly = false,
) {
  const [updated] = await db
    .update(sessions)
    .set({
      sandboxProvisioningRunId: null,
      // Clearing is another ownership transition: do not rewind a CAS
      // timestamp when Node and Postgres clocks differ or completion is fast.
      updatedAt: sql`GREATEST(clock_timestamp()::timestamp, ${sessions.updatedAt} + interval '1 millisecond')`,
    })
    .where(
      and(
        eq(sessions.id, sessionId),
        eq(sessions.sandboxProvisioningRunId, runId),
        archivedOnly
          ? and(
              eq(sessions.status, "archived"),
              isNull(sessions.lifecycleRunId),
            )
          : undefined,
      ),
    )
    .returning({ id: sessions.id });

  return Boolean(updated);
}

export async function deleteSession(sessionId: string): Promise<boolean> {
  // Discover owner before taking locks, then use the same user -> session
  // -> admission ordering as provisioning. RESTRICT must retain uncertain
  // allocations, not turn ordinary expired or cancelled waiters into 500s.
  const [owner] = await db
    .select({ userId: sessions.userId })
    .from(sessions)
    .where(eq(sessions.id, sessionId));
  if (!owner) return false;
  return db.transaction(async (tx) => {
    const [user] = await tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, owner.userId))
      .for("update");
    if (!user) return false;
    // Check the actual deletion predicate under the row lock before touching
    // a waiter. An unsuccessful delete must not also cancel ongoing work.
    const eligible = and(
      eq(sessions.id, sessionId),
      eq(sessions.userId, owner.userId),
      isNull(sessions.sandboxProvisioningRunId),
      or(
        sql`COALESCE(${sessions.sandboxState}->>'type', '') <> 'boxd'`,
        and(
          sql`COALESCE(${sessions.sandboxState}->>'machineId', '') = ''`,
          sql`COALESCE(${sessions.sandboxState}->>'machineName', '') = ''`,
        ),
      ),
      // Retired adapters cannot confirm remote deletion or recover a lost
      // identity. Preserve references just as we preserve Boxd identities;
      // only identity-free legacy rows are eligible for deliberate deletion.
      or(
        sql`COALESCE(${sessions.sandboxState}->>'type', '') NOT IN ('modal', 'novita')`,
        and(
          sql`COALESCE(${sessions.sandboxState}->>'sandboxId', '') = ''`,
          or(
            sql`COALESCE(${sessions.sandboxState}->>'type', '') <> 'modal'`,
            sql`COALESCE(${sessions.sandboxState}->>'volumeName', '') = ''`,
          ),
        ),
      ),
    );
    const [session] = await tx
      .select({ id: sessions.id })
      .from(sessions)
      .where(eligible)
      .for("update");
    if (!session) return false;
    const [admission] = await tx
      .select({ status: sandboxAdmissions.status })
      .from(sandboxAdmissions)
      .where(
        and(
          eq(sandboxAdmissions.sessionId, sessionId),
          eq(sandboxAdmissions.userId, owner.userId),
        ),
      )
      .for("update");
    if (admission && admission.status !== "waiting") return false;
    if (admission) {
      await tx
        .delete(sandboxAdmissions)
        .where(
          and(
            eq(sandboxAdmissions.sessionId, sessionId),
            eq(sandboxAdmissions.userId, owner.userId),
            eq(sandboxAdmissions.status, "waiting"),
          ),
        );
    }
    // Same predicate as the locked eligibility read. If a trigger suppresses
    // the DELETE, roll back any waiter removal rather than reporting false.
    const deleted = await tx
      .delete(sessions)
      .where(eligible)
      .returning({ id: sessions.id });
    if (!deleted.length && admission)
      throw new Error("Session deletion changed during transaction");
    return deleted.length > 0;
  });
}

export async function createChat(data: NewChat) {
  const [chat] = await db.insert(chats).values(data).returning();
  if (!chat) {
    throw new Error("Failed to create chat");
  }
  return chat;
}

/** Create the child chat and first user message as one durable commit. A
 * concurrent request using the same IDs returns the original child instead
 * of creating a duplicate or starting the same prompt again. */
export async function createChatWithInitialMessage(
  data: NewChat,
  message: Omit<NewChatMessage, "chatId">,
) {
  return db.transaction(async (tx) => {
    const [created] = await tx
      .insert(chats)
      .values(data)
      .onConflictDoNothing({ target: chats.id })
      .returning();
    if (!created) {
      const existing = await tx.query.chats.findFirst({
        where: and(eq(chats.id, data.id), eq(chats.sessionId, data.sessionId)),
      });
      const persisted = await tx.query.chatMessages.findFirst({
        where: and(
          eq(chatMessages.chatId, data.id),
          eq(chatMessages.id, message.id),
          eq(chatMessages.role, "user"),
        ),
      });
      if (!existing || !persisted)
        throw new Error("Child chat or initial message ID conflict");
      return { chat: existing, created: false };
    }
    // A message ID collision must abort the transaction, not leave a child
    // chat that appears successfully created while missing its first input.
    await tx.insert(chatMessages).values({ ...message, chatId: created.id });
    return { chat: created, created: true };
  });
}

export type ChatRunControl = Pick<
  typeof chats.$inferSelect,
  "status" | "activeStreamId"
>;
export function getChatById(
  chatId: string,
  options: { runControlOnly: true },
): Promise<ChatRunControl | undefined>;
export function getChatById(
  chatId: string,
  options: { omitQueuedPrompts: true; runControlOnly?: false },
): Promise<Omit<typeof chats.$inferSelect, "queuedPrompts"> | undefined>;
export function getChatById(
  chatId: string,
  options?: { runControlOnly?: false; omitQueuedPrompts?: false },
): Promise<typeof chats.$inferSelect | undefined>;
export async function getChatById(
  chatId: string,
  options?: { runControlOnly?: boolean; omitQueuedPrompts?: boolean },
): Promise<
  ChatRunControl | Omit<typeof chats.$inferSelect, "queuedPrompts"> | undefined
> {
  // Workflow cancellation polls only these two control fields. Do not
  // repeatedly fetch rich queued prompt payloads on their one-second path.
  // Ordinary reads, ownership checks and the queue API retain the full row.
  if (options?.runControlOnly) {
    return db.query.chats.findFirst({
      columns: { status: true, activeStreamId: true },
      where: eq(chats.id, chatId),
    });
  }
  // Chat first paint and title metadata do not need composer queue payloads.
  // The dedicated queue endpoint supplies them after hydration.
  if (options?.omitQueuedPrompts) {
    return db.query.chats.findFirst({
      columns: { queuedPrompts: false },
      where: eq(chats.id, chatId),
    });
  }
  return db.query.chats.findFirst({ where: eq(chats.id, chatId) });
}

/**
 * Get all chats for a session, ordered by most recent activity first.
 * Activity is tracked on chats.updatedAt and updated when new messages arrive.
 */
export function getChatsBySessionId(
  sessionId: string,
  options: { activeStreamsOnly: true },
): Promise<Array<Pick<typeof chats.$inferSelect, "id" | "activeStreamId">>>;
export function getChatsBySessionId(
  sessionId: string,
): Promise<Array<typeof chats.$inferSelect>>;
export async function getChatsBySessionId(
  sessionId: string,
  options?: { activeStreamsOnly: true },
) {
  if (options?.activeStreamsOnly) {
    return db.query.chats.findMany({
      columns: { id: true, activeStreamId: true },
      where: and(
        eq(chats.sessionId, sessionId),
        isNotNull(chats.activeStreamId),
      ),
      orderBy: [desc(chats.updatedAt), desc(chats.createdAt)],
    });
  }
  return db.query.chats.findMany({
    where: eq(chats.sessionId, sessionId),
    orderBy: [desc(chats.updatedAt), desc(chats.createdAt)],
  });
}

export type ChatSummary = Omit<typeof chats.$inferSelect, "queuedPrompts"> & {
  hasUnread: boolean;
  isStreaming: boolean;
};

/**
 * Returns sidebar/status metadata with per-user unread flags. Rich queued
 * payloads belong to the selected chat's separately authorized queue endpoint.
 */
export async function getChatSummariesBySessionId(
  sessionId: string,
  userId: string,
): Promise<ChatSummary[]> {
  const rows = await db
    .select({
      id: chats.id,
      sessionId: chats.sessionId,
      title: chats.title,
      modelId: chats.modelId,
      reasoningEffort: chats.reasoningEffort,
      activeStreamId: chats.activeStreamId,
      activeAssistantIdentity: chats.activeAssistantIdentity,
      lastSettledStreamId: chats.lastSettledStreamId,
      assistantCheckpointRevision: chats.assistantCheckpointRevision,
      status: chats.status,
      runStatusUpdatedAt: chats.runStatusUpdatedAt,
      lastAssistantMessageAt: chats.lastAssistantMessageAt,
      createdAt: chats.createdAt,
      updatedAt: chats.updatedAt,
      hasUnread: sql<boolean>`
        CASE
          WHEN ${chats.lastAssistantMessageAt} IS NULL THEN false
          WHEN ${chatReads.lastReadAt} IS NULL THEN true
          WHEN ${chats.lastAssistantMessageAt} > ${chatReads.lastReadAt} THEN true
          ELSE false
        END
      `,
      isStreaming: sql<boolean>`${activeStreamOrLiveStatusSql}`,
    })
    .from(chats)
    .leftJoin(
      chatReads,
      and(eq(chatReads.chatId, chats.id), eq(chatReads.userId, userId)),
    )
    .where(eq(chats.sessionId, sessionId))
    .orderBy(chats.createdAt);

  return rows;
}

export async function updateChat(
  chatId: string,
  data: Partial<Omit<NewChat, "id" | "sessionId" | "createdAt">>,
) {
  const [chat] = await db
    .update(chats)
    .set(data)
    .where(eq(chats.id, chatId))
    .returning();
  return chat;
}

export async function touchChat(chatId: string, activityAt = new Date()) {
  const [chat] = await db
    .update(chats)
    .set({ updatedAt: activityAt })
    .where(eq(chats.id, chatId))
    .returning();
  return chat;
}

export async function updateChatAssistantActivity(
  chatId: string,
  activityAt: Date,
  workflowRunId?: string,
) {
  const [chat] = await db
    .update(chats)
    .set({
      lastAssistantMessageAt: activityAt,
      updatedAt: activityAt,
    })
    .where(
      and(
        eq(chats.id, chatId),
        workflowRunId ? eq(chats.activeStreamId, workflowRunId) : undefined,
      ),
    )
    .returning();
  return chat;
}

/**
 * Refreshes `runStatusUpdatedAt` during long-running workflows so the 15-minute
 * `isRecentlyActive` guard in POST /api/chat never expires mid-run.
 */
export async function touchChatRunHeartbeat(
  chatId: string,
  workflowRunId?: string,
) {
  const now = new Date();
  await db
    .update(chats)
    .set({
      runStatusUpdatedAt: now,
      updatedAt: now,
    })
    .where(
      and(
        eq(chats.id, chatId),
        ...(workflowRunId
          ? [
              eq(chats.activeStreamId, workflowRunId),
              inArray(chats.status, ACTIVE_CHAT_RUN_STATUSES),
            ]
          : []),
      ),
    );
}

export async function updateChatActiveStreamId(
  chatId: string,
  streamId: string | null,
) {
  await db
    .update(chats)
    .set({ activeStreamId: streamId })
    .where(eq(chats.id, chatId));
}

/**
 * Atomically updates activeStreamId only when the current value matches
 * `expectedStreamId`. Returns true when the update succeeds.
 */
export async function compareAndSetChatActiveStreamId(
  chatId: string,
  expectedStreamId: string | null,
  nextStreamId: string | null,
  guards?: { onlyIfNotCancelled?: boolean; failIfActive?: boolean },
) {
  const activeStreamMatch =
    expectedStreamId === null
      ? isNull(chats.activeStreamId)
      : eq(chats.activeStreamId, expectedStreamId);

  const [updated] = await db
    .update(chats)
    .set({
      activeStreamId: nextStreamId,
      ...(nextStreamId === null && expectedStreamId !== null
        ? { lastSettledStreamId: expectedStreamId }
        : {}),
      ...(guards?.failIfActive && nextStreamId === null
        ? {
            status: sql<ChatRunStatus>`case when ${chats.status} in ('queued','running','sleeping','resuming') then 'failed' else ${chats.status} end`,
            runStatusUpdatedAt: sql`case when ${chats.status} in ('queued','running','sleeping','resuming') then now() else ${chats.runStatusUpdatedAt} end`,
          }
        : {}),
    })
    .where(
      and(
        eq(chats.id, chatId),
        activeStreamMatch,
        ...(guards?.onlyIfNotCancelled ? [ne(chats.status, "cancelled")] : []),
      ),
    )
    .returning({ id: chats.id });

  return Boolean(updated);
}

/**
 * Durable chat lifecycle. See `chats.status` in schema.ts.
 *
 * ONLY the workflow (and the API route that enqueues it) call this -- the
 * client never writes run state, it reads it. Terminal transitions belong
 * in the same transaction as the final message persist + activeStreamId
 * clear so status, transcript and stream pointer cannot disagree.
 *
 * Pass `guards.onlyIfActiveStreamId` to make the write a compare-and-set
 * on the stream pointer: a string only matches that run, null only
 * matches an empty slot. Callers that observed the pointer before writing
 * MUST guard, or a stale writer can flip a newer run's status.
 */
export type ChatRunStatus =
  | "idle"
  | "queued"
  | "running"
  | "sleeping"
  | "resuming"
  | "completed"
  | "failed"
  | "cancelled";

/** Statuses that mean "a run owns this chat right now". */
export const ACTIVE_CHAT_RUN_STATUSES: ChatRunStatus[] = [
  "queued",
  "running",
  "sleeping",
  "resuming",
];

export async function setChatRunStatus(
  chatId: string,
  status: ChatRunStatus,
  guards?: {
    onlyIfActiveStreamId?: string | null;
    onlyIfActiveStatus?: boolean;
  },
): Promise<boolean> {
  // Distinguish "no guard" (undefined) from "guard on an empty slot"
  // (null): the latter only fires while no newer run has claimed the
  // stream pointer, so a terminal write can never cross runs.
  const onlyIfActiveStreamId = guards?.onlyIfActiveStreamId;
  const streamGuard =
    onlyIfActiveStreamId === undefined
      ? undefined
      : onlyIfActiveStreamId === null
        ? isNull(chats.activeStreamId)
        : eq(chats.activeStreamId, onlyIfActiveStreamId);

  const protectCancelledGuard =
    typeof onlyIfActiveStreamId === "string" && status !== "cancelled"
      ? ne(chats.status, "cancelled")
      : undefined;

  const conditions = [eq(chats.id, chatId)];
  if (streamGuard) {
    conditions.push(streamGuard);
  }
  if (protectCancelledGuard) {
    conditions.push(protectCancelledGuard);
  }

  if (guards?.onlyIfActiveStatus)
    conditions.push(inArray(chats.status, ACTIVE_CHAT_RUN_STATUSES));

  const [updated] = await db
    .update(chats)
    .set({ status, runStatusUpdatedAt: new Date() })
    .where(and(...conditions))
    .returning({ id: chats.id });
  return Boolean(updated);
}

/**
 * Marks a chat `failed` ONLY if a run still owns it.
 *
 * Terminal states are written where they are known -- completed by
 * persistFinalAssistantMessage, cancelled by the stop route -- so this is
 * the fallback for a turn that ended abnormally. The status guard is the
 * whole point: without it, the finally-block would stomp a successful
 * or already-cancelled outcome.
 */
/**
 * Transitions a session's status to a terminal state ('completed' or 'failed')
 * unless the session is already archived.
 */
export async function reconcileSessionStatus(
  sessionId: string,
  status: "completed" | "failed",
  failureReason?: string | null,
): Promise<void> {
  const patch = buildSessionStatusReconcilePatch(status, failureReason);
  await db
    .update(sessions)
    .set({
      ...patch,
      // Keep an already-recorded specific failure reason: a later reconcile
      // without a reason must not replace it with the generic default.
      ...(status === "failed" && patch.lifecycleError !== undefined
        ? {
            // Keep an existing specific reason, but let a later specific
            // reason replace NULL or the generic fallback so better
            // diagnostics are not silently discarded.
            lifecycleError:
              patch.lifecycleError === DEFAULT_SESSION_FAILURE_REASON
                ? sql`coalesce(${sessions.lifecycleError}, ${patch.lifecycleError})`
                : sql`case when ${sessions.lifecycleError} is null or ${sessions.lifecycleError} = ${DEFAULT_SESSION_FAILURE_REASON} then ${patch.lifecycleError} else ${sessions.lifecycleError} end`,
          }
        : {}),
    })
    .where(and(eq(sessions.id, sessionId), ne(sessions.status, "archived")));
}

export async function failActiveChatRun(chatId: string): Promise<void> {
  await db
    .update(chats)
    .set({ status: "failed", runStatusUpdatedAt: new Date() })
    .where(
      and(
        eq(chats.id, chatId),
        inArray(chats.status, ACTIVE_CHAT_RUN_STATUSES),
      ),
    );
}

/**
 * Idempotently claims the activeStreamId slot for the given workflow run.
 *
 * Returns true when the slot is now owned by `workflowRunId` — i.e. it was
 * either null (we just set it) or already equal to `workflowRunId` (no-op).
 * Returns false when the slot is set to a different runId (conflict).
 *
 * Used so a workflow can self-persist its runId as its first step, ensuring
 * `activeStreamId` is recorded as long as the workflow itself is running —
 * even if the HTTP handler that started it was killed before its own CAS
 * write completed.
 */
export async function claimChatActiveStreamId(
  chatId: string,
  workflowRunId: string,
): Promise<boolean> {
  const [updated] = await db
    .update(chats)
    .set({ activeStreamId: workflowRunId })
    .where(
      and(
        eq(chats.id, chatId),
        or(
          isNull(chats.activeStreamId),
          eq(chats.activeStreamId, workflowRunId),
        ),
      ),
    )
    .returning({ id: chats.id });

  return Boolean(updated);
}

/**
 * Atomic single-round-trip variant of claimChatActiveStreamId that also returns
 * the chat row's current lifecycle status (e.g. "cancelled"), eliminating the
 * extra post-claim getChatById round-trip on the POST /api/chat hot path.
 */
export async function claimChatActiveStreamIdWithStatus(
  chatId: string,
  workflowRunId: string,
): Promise<{ claimed: boolean; status: string | null }> {
  const [updated] = await db
    .update(chats)
    .set({ activeStreamId: workflowRunId })
    .where(
      and(
        eq(chats.id, chatId),
        or(
          isNull(chats.activeStreamId),
          eq(chats.activeStreamId, workflowRunId),
        ),
      ),
    )
    .returning({ id: chats.id, status: chats.status });

  return {
    claimed: Boolean(updated),
    status: updated?.status ?? null,
  };
}

/**
 * Atomic single-round-trip workflow claim: rejects already-cancelled chats,
 * claims an empty/same/previous-segment activeStreamId slot, and transitions
 * status to "running" in ONE SQL UPDATE instead of 3 sequential queries.
 */
export async function claimChatActiveStreamAndMarkRunning(
  chatId: string,
  workflowRunId: string,
  previousWorkflowRunId?: string,
  assistantMessageId?: string,
): Promise<boolean> {
  const slotMatches = previousWorkflowRunId
    ? or(
        isNull(chats.activeStreamId),
        eq(chats.activeStreamId, workflowRunId),
        eq(chats.activeStreamId, previousWorkflowRunId),
      )
    : or(isNull(chats.activeStreamId), eq(chats.activeStreamId, workflowRunId));

  const [updated] = await db
    .update(chats)
    .set({
      activeStreamId: workflowRunId,
      activeAssistantIdentity: assistantMessageId
        ? { workflowRunId, assistantMessageId }
        : null,
      status: "running",
      runStatusUpdatedAt: new Date(),
    })
    .where(
      and(
        eq(chats.id, chatId),
        or(isNull(chats.status), ne(chats.status, "cancelled")),
        slotMatches,
      ),
    )
    .returning({ id: chats.id });

  return Boolean(updated);
}

export async function deleteChat(chatId: string) {
  await db.delete(chats).where(eq(chats.id, chatId));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function cloneChatMessagePartsWithId(parts: unknown, id: string): unknown {
  const clonedParts = structuredClone(parts);
  if (!isRecord(clonedParts)) {
    return clonedParts;
  }

  return {
    ...clonedParts,
    id,
  };
}

type ForkChatThroughMessageInput = {
  userId: string;
  sourceChatId: string;
  throughMessageId: string;
  forkedChat: Pick<NewChat, "id" | "sessionId" | "title" | "modelId">;
};

type ForkChatThroughMessageResult =
  | { status: "created"; chat: typeof chats.$inferSelect }
  | { status: "message_not_found" }
  | { status: "not_assistant_message" };

export async function forkChatThroughMessage(
  input: ForkChatThroughMessageInput,
): Promise<ForkChatThroughMessageResult> {
  return db.transaction(async (tx) => {
    const sourceMessages = await tx
      .select({
        id: chatMessages.id,
        role: chatMessages.role,
        parts: chatMessages.parts,
        createdAt: chatMessages.createdAt,
      })
      .from(chatMessages)
      .where(eq(chatMessages.chatId, input.sourceChatId))
      .orderBy(chatMessages.createdAt, chatMessages.id);

    const throughMessageIndex = sourceMessages.findIndex(
      (message) => message.id === input.throughMessageId,
    );
    if (throughMessageIndex < 0) {
      return { status: "message_not_found" };
    }

    const throughMessage = sourceMessages[throughMessageIndex];
    if (!throughMessage || throughMessage.role !== "assistant") {
      return { status: "not_assistant_message" };
    }

    const now = new Date();
    const [forkedChat] = await tx
      .insert(chats)
      .values({
        ...input.forkedChat,
        activeStreamId: null,
        lastAssistantMessageAt: throughMessage.createdAt,
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    if (!forkedChat) {
      throw new Error("Failed to create forked chat");
    }

    const messagesToCopy = sourceMessages.slice(0, throughMessageIndex + 1);
    if (messagesToCopy.length > 0) {
      await tx.insert(chatMessages).values(
        messagesToCopy.map((message) => {
          const forkedMessageId = crypto.randomUUID();
          return {
            id: forkedMessageId,
            chatId: forkedChat.id,
            role: message.role,
            parts: cloneChatMessagePartsWithId(message.parts, forkedMessageId),
            createdAt: message.createdAt,
          };
        }),
      );
    }

    await tx
      .insert(chatReads)
      .values({
        userId: input.userId,
        chatId: forkedChat.id,
        lastReadAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [chatReads.userId, chatReads.chatId],
        set: {
          lastReadAt: now,
          updatedAt: now,
        },
      });

    return {
      status: "created",
      chat: forkedChat,
    };
  });
}

export async function createChatMessage(data: NewChatMessage) {
  const [message] = await db.insert(chatMessages).values(data).returning();
  if (!message) {
    throw new Error("Failed to create chat message");
  }
  return message;
}

/**
 * Creates a chat message if it doesn't already exist (idempotent insert).
 * Uses onConflictDoNothing to handle race conditions gracefully.
 * Returns the message if created, or undefined if it already existed.
 */
export async function createChatMessageIfNotExists(data: NewChatMessage) {
  const [message] = await db
    .insert(chatMessages)
    .values(data)
    .onConflictDoNothing({ target: chatMessages.id })
    .returning();
  return message;
}

/** Direct ingress acknowledgement, scoped to the authenticated owner and
 * exact chat/session. A conflict never mutates the chat lifecycle or row.
 * Mark queued in the same commit as a confirmed body so stream probes cannot
 * see a newly accepted message in an idle chat. */
export async function acknowledgeDirectUserIngress(params: {
  userId: string;
  sessionId: string;
  chatId: string;
  body: import("@/lib/chat/user-ingress-body").UserIngressBody;
}): Promise<"inserted" | "equivalent" | "conflict"> {
  const { existingUserIngressBodyMatches, userIngressBodyMetadata } =
    await import("@/lib/chat/user-ingress-body");
  const { userId, sessionId, chatId, body } = params;
  return db.transaction(async (tx) => {
    // Lock owner/session before chat, matching the app's session→chat
    // ordering. SHARE conflicts with ordinary non-key archive/ownership
    // updates: a writer either commits before this read (and is rejected)
    // or waits until the complete acknowledgement has committed.
    const [ownedSession] = await tx
      .select({ id: sessions.id })
      .from(sessions)
      .where(
        and(
          eq(sessions.id, sessionId),
          eq(sessions.userId, userId),
          ne(sessions.status, "archived"),
        ),
      )
      .for("share");
    if (!ownedSession) return "conflict";
    const [scope] = await tx
      .select({ id: chats.id, activeStreamId: chats.activeStreamId })
      .from(chats)
      .where(and(eq(chats.id, chatId), eq(chats.sessionId, ownedSession.id)))
      .for("update");
    if (!scope || scope.activeStreamId !== null) return "conflict";
    const [inserted] = await tx
      .insert(chatMessages)
      .values({
        id: body.id,
        chatId,
        role: "user",
        parts: body.sanitized,
        metadata: userIngressBodyMetadata(body),
      })
      .onConflictDoNothing({ target: chatMessages.id })
      .returning({ id: chatMessages.id });
    if (!inserted) {
      const [existing] = await tx
        .select({
          id: chatMessages.id,
          role: chatMessages.role,
          parts: chatMessages.parts,
          metadata: chatMessages.metadata,
        })
        .from(chatMessages)
        .where(
          and(eq(chatMessages.id, body.id), eq(chatMessages.chatId, chatId)),
        )
        .for("share");
      if (!existing || !existingUserIngressBodyMatches(existing, body))
        return "conflict";
    }
    await tx
      .update(chats)
      .set({ status: "queued", runStatusUpdatedAt: new Date() })
      .where(and(eq(chats.id, chatId), isNull(chats.activeStreamId)));
    return inserted ? "inserted" : "equivalent";
  });
}

/**
 * Upserts a chat message - inserts if new, updates parts if already exists.
 * Use this for assistant messages that may have tool results added client-side.
 */
export async function upsertChatMessage(data: NewChatMessage) {
  const [message] = await db
    .insert(chatMessages)
    .values(data)
    .onConflictDoUpdate({
      target: chatMessages.id,
      set: { parts: data.parts },
    })
    .returning();
  return message;
}

type UpsertChatMessageScopedResult =
  | { status: "inserted"; message: typeof chatMessages.$inferSelect }
  | { status: "updated"; message: typeof chatMessages.$inferSelect }
  | { status: "conflict" };

/**
 * Upserts a chat message only when the existing row matches the same chat and role.
 * This prevents accidental overwrite when an ID collision occurs across chats/roles.
 */
function mergeAssistantPayloadPreservingText(
  existingPartsCol: unknown,
  existingMetadata: unknown,
  incomingPartsCol: unknown,
  incomingMetadata: unknown,
  preserveCheckpointProgress = false,
): { parts: unknown; metadata: unknown } {
  const extractParts = (val: unknown): unknown[] => {
    if (Array.isArray(val)) return val;
    if (val && typeof val === "object" && "parts" in val) {
      const p = (val as { parts?: unknown }).parts;
      return Array.isArray(p) ? p : [];
    }
    return [];
  };
  const existingParts = extractParts(existingPartsCol);
  const incomingParts = extractParts(incomingPartsCol);

  const countTextChars = (parts: unknown[]) =>
    parts.reduce<number>((sum, p) => {
      if (
        p &&
        typeof p === "object" &&
        (p as { type?: unknown }).type === "text" &&
        typeof (p as { text?: unknown }).text === "string"
      ) {
        return sum + (p as { text: string }).text.trim().length;
      }
      return sum;
    }, 0);

  const existingTextChars = countTextChars(existingParts);
  const incomingTextChars = countTextChars(incomingParts);

  if (preserveCheckpointProgress) {
    const mergedParts = mergeStopCheckpointParts(existingParts, incomingParts);
    const parts = Array.isArray(existingPartsCol)
      ? mergedParts
      : {
          ...(existingPartsCol as Record<string, unknown>),
          parts: mergedParts,
        };
    return { parts, metadata: existingMetadata };
  }

  const mergedParts =
    incomingParts.length === 0 && existingParts.length > 0
      ? existingParts
      : existingTextChars > incomingTextChars && incomingTextChars === 0
        ? [...existingParts, ...incomingParts]
        : incomingParts;

  const finalPartsCol =
    incomingPartsCol &&
    typeof incomingPartsCol === "object" &&
    !Array.isArray(incomingPartsCol)
      ? { ...(incomingPartsCol as Record<string, unknown>), parts: mergedParts }
      : mergedParts;

  const mergedMeta =
    existingMetadata &&
    typeof existingMetadata === "object" &&
    incomingMetadata &&
    typeof incomingMetadata === "object"
      ? {
          ...(existingMetadata as Record<string, unknown>),
          ...(incomingMetadata as Record<string, unknown>),
        }
      : (incomingMetadata ?? existingMetadata);

  return { parts: finalPartsCol, metadata: mergedMeta };
}

/** A terminal unknown outcome may have completed external side effects after
 * the workflow's last returned step. Never replace newer saved tool/text or
 * usage receipts with the orchestration frame's stale in-memory assistant.
 * Existing metadata column retains merged fields; mirror it into the wrapper
 * so both storage formats render the same safe failure notice. */
function annotateUnconfirmedAssistantCheckpoint(
  storedParts: unknown,
  storedMetadata: unknown,
  failureNotice: string,
): { parts: unknown; metadata: Record<string, unknown> } {
  const wrapped =
    isRecord(storedParts) && !Array.isArray(storedParts)
      ? storedParts
      : undefined;
  const parts = Array.isArray(storedParts)
    ? storedParts
    : Array.isArray(wrapped?.parts)
      ? wrapped.parts
      : [];
  const metadata = {
    ...(isRecord(wrapped?.metadata) ? wrapped.metadata : {}),
    ...(isRecord(storedMetadata) ? storedMetadata : {}),
    turnError: failureNotice,
  };
  const containsText = parts.some(
    (part) =>
      isRecord(part) &&
      part.type === "text" &&
      typeof part.text === "string" &&
      part.text.trim().length > 0,
  );
  const annotatedParts = containsText
    ? parts
    : [...parts, { type: "text", text: failureNotice }];
  return {
    parts: wrapped
      ? { ...wrapped, parts: annotatedParts, metadata }
      : annotatedParts,
    metadata,
  };
}

/**
 * Browser stop snapshots are observations of a streaming prefix, not edits.
 * Retain the durable spine and accept only compatible progress. A divergent
 * part means the remaining browser suffix cannot be safely aligned.
 */
function mergeStopCheckpointParts(
  existing: unknown[],
  incoming: unknown[],
): unknown[] {
  const merged = [...existing];
  let compatible = true;
  for (let i = 0; i < Math.min(existing.length, incoming.length); i++) {
    const saved = existing[i];
    const next = incoming[i];
    if (!isRecord(saved) || !isRecord(next) || saved.type !== next.type) {
      compatible = false;
      break;
    }
    if (
      typeof saved.toolCallId === "string" ||
      typeof next.toolCallId === "string"
    ) {
      if (
        saved.toolCallId !== next.toolCallId ||
        saved.toolName !== next.toolName
      ) {
        compatible = false;
        break;
      }
      // The browser is not a trusted execution/approval receipt. No tool
      // state, input, output, or approval metadata may be written by Stop.
      // An altered receipt also makes a new suffix untrustworthy.
      if (!isDeepStrictEqual(saved, next)) compatible = false;
      continue;
    }
    if (
      saved.type === "text" &&
      typeof saved.text === "string" &&
      typeof next.text === "string"
    ) {
      if (next.text.startsWith(saved.text)) {
        if (next.text.length > saved.text.length)
          merged[i] = { ...saved, text: next.text };
      } else if (saved.text.startsWith(next.text)) {
        compatible = false;
      } else {
        compatible = false;
        break;
      }
      continue;
    }
    // Retain existing nontext data. Reasoning and tool receipts may only
    // come from trusted workflow/approval persistence paths.
    if (!isDeepStrictEqual(saved, next)) {
      compatible = false;
      break;
    }
  }
  if (compatible) {
    for (const part of incoming.slice(existing.length)) {
      if (!isRecord(part)) break;
      if (part.type === "text" && typeof part.text === "string") {
        merged.push({ type: "text", text: part.text });
      } else if (part.type === "step-start") {
        // UI-only separator; cannot authorize or prove side effects.
        merged.push({ type: "step-start" });
      } else if (part.type === "reasoning") {
        // Skip untrusted reasoning content, but allow visible text.
        continue;
      } else {
        // Never append a tool or data receipt, nor a suffix that depends
        // on a tool or data event which the server has not checkpointed.
        break;
      }
    }
  }
  return merged;
}

function stopSnapshotParts(data: NewChatMessage): unknown[] {
  const parts = data.parts;
  return Array.isArray(parts)
    ? parts
    : isRecord(parts) && Array.isArray(parts.parts)
      ? parts.parts
      : [];
}

export type ContinuationCheckpointScope = {
  userId: string;
  sessionId: string;
  chatId: string;
  workflowRunId: string;
  assistantId: string;
};

type ChatMessageTx = Parameters<Parameters<typeof db.transaction>[0]>[0];

function checkpointMatchesScope(
  data: NewChatMessage,
  scope: ContinuationCheckpointScope,
): boolean {
  return (
    data.role === "assistant" &&
    data.chatId === scope.chatId &&
    data.id === scope.assistantId &&
    isRecord(data.parts) &&
    data.parts.id === scope.assistantId &&
    data.parts.role === "assistant" &&
    Array.isArray(data.parts.parts)
  );
}

// Session lock precedes the chat ownership lock, as in continuity settlement.
async function lockContinuationCheckpointOwner(
  tx: ChatMessageTx,
  scope: ContinuationCheckpointScope,
): Promise<boolean> {
  const [session] = await tx
    .select({ id: sessions.id })
    .from(sessions)
    .where(
      and(eq(sessions.id, scope.sessionId), eq(sessions.userId, scope.userId)),
    )
    .for("share");
  if (!session) return false;
  const [chat] = await tx
    .select({
      sessionId: chats.sessionId,
      status: chats.status,
      activeStreamId: chats.activeStreamId,
      activeAssistantIdentity: chats.activeAssistantIdentity,
    })
    .from(chats)
    .where(eq(chats.id, scope.chatId))
    .for("update");
  return Boolean(
    chat &&
    chat.sessionId === scope.sessionId &&
    chat.status !== "cancelled" &&
    chat.activeStreamId === scope.workflowRunId &&
    chat.activeAssistantIdentity?.workflowRunId === scope.workflowRunId &&
    chat.activeAssistantIdentity.assistantMessageId === scope.assistantId,
  );
}

/** Independently read the exact committed JSONB checkpoint under current
 * owner/run/assistant scope. Only a matching row qualifies, even if the write
 * acknowledgement was lost. Compare on the DB, not a full message download.
 * Existing metadata is intentionally merged by the ordinary upsert; require
 * every supplied top-level metadata field exactly, preserving older extras. */
export async function confirmContinuationCheckpointScoped(
  data: NewChatMessage,
  scope: ContinuationCheckpointScope,
): Promise<"confirmed" | "ownership_lost" | "unconfirmed"> {
  if (!checkpointMatchesScope(data, scope)) return "unconfirmed";
  return db.transaction(async (tx) => {
    if (!(await lockContinuationCheckpointOwner(tx, scope)))
      return "ownership_lost";
    const expectedMetadata = JSON.stringify(data.metadata ?? null);
    const metadataMatches =
      data.metadata == null
        ? sql`coalesce(${chatMessages.metadata}, 'null'::jsonb) = 'null'::jsonb`
        : sql`(coalesce(${chatMessages.metadata}, '{}'::jsonb) || ${expectedMetadata}::jsonb) = coalesce(${chatMessages.metadata}, '{}'::jsonb)`;
    const [row] = await tx
      .select({ id: chatMessages.id })
      .from(chatMessages)
      .where(
        and(
          eq(chatMessages.id, scope.assistantId),
          eq(chatMessages.chatId, scope.chatId),
          eq(chatMessages.role, "assistant"),
          sql`${chatMessages.parts} = ${JSON.stringify(data.parts)}::jsonb`,
          metadataMatches,
        ),
      )
      .limit(1);
    return row ? "confirmed" : "unconfirmed";
  });
}

// Match the actual JSONB wire representation, including undefined fields
// and Date serialization, not a JavaScript structured clone.
function checkpointJsonbValue(value: unknown): unknown {
  const encoded = JSON.stringify(value);
  return encoded === undefined ? null : JSON.parse(encoded);
}

export async function upsertChatMessageScoped(
  data: NewChatMessage,
  opts?: {
    workflowRunId?: string;
    preserveCheckpointProgress?: boolean;
    continuationScope?: ContinuationCheckpointScope;
  },
): Promise<UpsertChatMessageScopedResult> {
  if (
    opts?.continuationScope &&
    !checkpointMatchesScope(data, opts.continuationScope)
  )
    return { status: "conflict" };
  return db.transaction(async (tx) => {
    // A delayed checkpoint from a stopped/superseded workflow must never
    // overwrite the newer segment's same assistant message.
    if (opts?.continuationScope) {
      if (
        opts.workflowRunId !== opts.continuationScope.workflowRunId ||
        opts.preserveCheckpointProgress ||
        !(await lockContinuationCheckpointOwner(tx, opts.continuationScope))
      )
        return { status: "conflict" };
    } else if (
      data.role === "assistant" ||
      opts?.workflowRunId ||
      opts?.preserveCheckpointProgress
    ) {
      const [owner] = await tx
        .select({
          activeStreamId: chats.activeStreamId,
          activeAssistantIdentity: chats.activeAssistantIdentity,
        })
        .from(chats)
        .where(eq(chats.id, data.chatId))
        .for("update");
      if (
        !owner ||
        (opts?.workflowRunId && owner.activeStreamId !== opts.workflowRunId) ||
        (opts?.preserveCheckpointProgress &&
          (data.role !== "assistant" ||
            !opts.workflowRunId ||
            owner.activeAssistantIdentity?.workflowRunId !==
              opts.workflowRunId ||
            owner.activeAssistantIdentity.assistantMessageId !== data.id))
      )
        return { status: "conflict" };
    }
    const stopParts = opts?.preserveCheckpointProgress
      ? mergeStopCheckpointParts([], stopSnapshotParts(data))
      : undefined;
    // Even a first browser snapshot cannot insert untrusted tool receipts or
    // metadata. Skip a receipt-only snapshot rather than create a phantom.
    const insertData = stopParts
      ? {
          ...data,
          parts: { id: data.id, role: "assistant", parts: stopParts },
          metadata: null,
        }
      : data;
    const [inserted] =
      stopParts &&
      !stopParts.some(
        (part) =>
          isRecord(part) &&
          part.type === "text" &&
          typeof part.text === "string" &&
          part.text.length > 0,
      )
        ? []
        : await tx
            .insert(chatMessages)
            .values(insertData)
            .onConflictDoNothing({ target: chatMessages.id })
            .returning();

    if (inserted) {
      if (data.role === "assistant")
        await tx
          .update(chats)
          .set({
            assistantCheckpointRevision: sql`${chats.assistantCheckpointRevision} + 1`,
            ...(opts?.continuationScope
              ? {
                  lastAssistantMessageAt: new Date(),
                  updatedAt: new Date(),
                  runStatusUpdatedAt: new Date(),
                }
              : {}),
          })
          .where(eq(chats.id, data.chatId))
          .returning({ id: chats.id });
      return { status: "inserted", message: inserted };
    }

    const existing = await tx.query.chatMessages.findFirst({
      where: and(
        eq(chatMessages.id, data.id),
        eq(chatMessages.chatId, data.chatId),
        eq(chatMessages.role, data.role),
      ),
    });

    if (!existing) {
      return { status: "conflict" };
    }

    const merged =
      data.role === "assistant"
        ? mergeAssistantPayloadPreservingText(
            existing.parts,
            existing.metadata,
            data.parts,
            data.metadata,
            opts?.preserveCheckpointProgress,
          )
        : { parts: data.parts, metadata: data.metadata };

    if (
      opts?.continuationScope &&
      !isDeepStrictEqual(
        checkpointJsonbValue(merged.parts),
        checkpointJsonbValue(data.parts),
      )
    )
      return { status: "conflict" };

    if (
      data.role === "assistant" &&
      isDeepStrictEqual(existing.parts, merged.parts) &&
      isDeepStrictEqual(existing.metadata ?? null, merged.metadata ?? null)
    ) {
      return { status: "updated", message: existing };
    }

    const [updated] = await tx
      .update(chatMessages)
      .set({ parts: merged.parts, metadata: merged.metadata })
      .where(
        and(
          eq(chatMessages.id, data.id),
          eq(chatMessages.chatId, data.chatId),
          eq(chatMessages.role, data.role),
        ),
      )
      .returning();

    if (updated) {
      if (data.role === "assistant")
        await tx
          .update(chats)
          .set({
            assistantCheckpointRevision: sql`${chats.assistantCheckpointRevision} + 1`,
            ...(opts?.continuationScope
              ? { updatedAt: new Date(), runStatusUpdatedAt: new Date() }
              : {}),
          })
          .where(eq(chats.id, data.chatId))
          .returning({ id: chats.id });
      return { status: "updated", message: updated };
    }

    return { status: "conflict" };
  });
}

type UpsertChatMessageAndClearActiveStreamResult =
  | {
      status: "inserted";
      message: typeof chatMessages.$inferSelect;
      chatFinalized: boolean;
    }
  | {
      status: "updated";
      message: typeof chatMessages.$inferSelect;
      chatFinalized: boolean;
    }
  | { status: "conflict" };

/**
 * Atomic final-assistant persist (upstream open-agents #845).
 *
 * Persists the assistant message AND conditionally clears the chat's
 * activeStreamId in ONE transaction, so there is no window where the
 * message is durable but the chat still looks "streaming". In the old
 * two-step flow, a page refresh landing in that window re-attached to
 * the finished workflow and replayed the response into the transcript
 * (duplicate response on refresh).
 *
 * The clear is a compare-and-set against workflowRunId: a newer
 * workflow that legitimately owns the slot is never clobbered by a
 * late-finishing older one. When `opts.finalizeStatus` is provided,
 * the terminal status is written in the SAME update, guarded by the
 * same ownership predicate -- a stale run can never overwrite a newer
 * run's "queued"/"running" (or the stop route's "cancelled").
 */
export async function upsertChatMessageAndClearActiveStream(
  data: NewChatMessage,
  workflowRunId: string,
  opts?: {
    finalizeStatus?: ChatRunStatus;
    /** Safe server-authored notice for a lost/unconfirmed execution outcome. */
    unconfirmedFailureNotice?: string;
  },
): Promise<UpsertChatMessageAndClearActiveStreamResult> {
  const failureNotice = opts?.unconfirmedFailureNotice;
  if (
    failureNotice !== undefined &&
    (!failureNotice.trim() ||
      data.role !== "assistant" ||
      opts?.finalizeStatus !== "failed")
  ) {
    return { status: "conflict" };
  }
  const terminalStatus =
    opts?.finalizeStatus === "completed" || opts?.finalizeStatus === "failed"
      ? opts.finalizeStatus
      : undefined;
  const pilotUserId =
    data.role === "assistant" && terminalStatus
      ? continuityPilotUserId()
      : undefined;
  return db.transaction(async (tx) => {
    const shadowScope = pilotUserId
      ? await lockContinuityPilotSession(tx, data.chatId, pilotUserId)
      : undefined;
    // Acquire ownership BEFORE mutating the message, not just before
    // clearing the pointer. Same assistant IDs span continuation segments.
    const [owner] = await tx
      .select({
        sessionId: chats.sessionId,
        activeStreamId: chats.activeStreamId,
        lastSettledStreamId: chats.lastSettledStreamId,
        status: chats.status,
        activeAssistantIdentity: chats.activeAssistantIdentity,
      })
      .from(chats)
      .where(eq(chats.id, data.chatId))
      .for("update");
    // A concurrent chat reassignment must not attribute a receipt to the
    // original tenant. Session SHARE precedes the chat lock.
    if (shadowScope && owner?.sessionId !== shadowScope.sessionId)
      return { status: "conflict" };
    // Server-generated run/message identifiers must be bounded. Fail closed
    // only for the opted-in account, rather than commit a missing receipt.
    if (
      shadowScope &&
      (!isBoundedContinuityId(workflowRunId) || !isBoundedContinuityId(data.id))
    )
      return { status: "conflict" };
    if (
      failureNotice !== undefined &&
      (owner?.activeAssistantIdentity?.workflowRunId !== workflowRunId ||
        owner.activeAssistantIdentity.assistantMessageId !== data.id)
    ) {
      return { status: "conflict" };
    }
    if (
      !owner ||
      owner.activeStreamId !== workflowRunId ||
      (opts?.finalizeStatus &&
        opts.finalizeStatus !== "cancelled" &&
        owner.status === "cancelled")
    ) {
      // An acknowledged transaction may be replayed after commit. Return
      // the already durable row without applying its older payload again.
      if (
        owner?.activeStreamId === null &&
        owner.lastSettledStreamId === workflowRunId &&
        owner.status === (opts?.finalizeStatus ?? "completed")
      ) {
        const existing = await tx.query.chatMessages.findFirst({
          where: and(
            eq(chatMessages.id, data.id),
            eq(chatMessages.chatId, data.chatId),
            eq(chatMessages.role, data.role),
          ),
        });
        if (existing)
          return { status: "updated", message: existing, chatFinalized: true };
      }
      return { status: "conflict" };
    }
    const insertData =
      failureNotice === undefined
        ? data
        : {
            ...data,
            ...annotateUnconfirmedAssistantCheckpoint(
              data.parts,
              data.metadata,
              failureNotice,
            ),
          };
    const [inserted] = await tx
      .insert(chatMessages)
      .values(insertData)
      .onConflictDoNothing({ target: chatMessages.id })
      .returning();

    let status: UpsertChatMessageScopedResult["status"] = "inserted";
    let message: typeof chatMessages.$inferSelect | undefined = inserted;
    let assistantChanged = data.role === "assistant" && Boolean(inserted);

    if (!inserted) {
      const existing = await tx.query.chatMessages.findFirst({
        where: and(
          eq(chatMessages.id, data.id),
          eq(chatMessages.chatId, data.chatId),
          eq(chatMessages.role, data.role),
        ),
      });

      if (!existing) {
        status = "conflict";
      } else {
        const merged =
          failureNotice !== undefined
            ? annotateUnconfirmedAssistantCheckpoint(
                existing.parts,
                existing.metadata,
                failureNotice,
              )
            : data.role === "assistant"
              ? mergeAssistantPayloadPreservingText(
                  existing.parts,
                  existing.metadata,
                  data.parts,
                  data.metadata,
                )
              : { parts: data.parts, metadata: data.metadata };

        if (
          data.role === "assistant" &&
          isDeepStrictEqual(existing.parts, merged.parts) &&
          isDeepStrictEqual(existing.metadata ?? null, merged.metadata ?? null)
        ) {
          status = "updated";
          message = existing;
        } else {
          const [updated] = await tx
            .update(chatMessages)
            .set({ parts: merged.parts, metadata: merged.metadata })
            .where(
              and(
                eq(chatMessages.id, data.id),
                eq(chatMessages.chatId, data.chatId),
                eq(chatMessages.role, data.role),
              ),
            )
            .returning();

          if (updated) {
            status = "updated";
            message = updated;
            assistantChanged = data.role === "assistant";
          } else {
            status = "conflict";
          }
        }
      }
    }

    let chatFinalized = false;
    if (status !== "conflict") {
      // CAS-clear inside the SAME transaction as the upsert. The terminal
      // status (when requested) rides on the same guarded UPDATE: it lands
      // only if this workflowRunId still owns the chat's stream slot.
      const finalize = opts?.finalizeStatus;
      const [updatedChat] = await tx
        .update(chats)
        .set({
          activeStreamId: null,
          lastSettledStreamId: workflowRunId,
          ...(assistantChanged
            ? {
                assistantCheckpointRevision: sql`${chats.assistantCheckpointRevision} + 1`,
              }
            : {}),
          ...(finalize
            ? { status: finalize, runStatusUpdatedAt: new Date() }
            : {}),
        })
        .where(
          and(
            eq(chats.id, data.chatId),
            eq(chats.activeStreamId, workflowRunId),
            ...(finalize && finalize !== "cancelled"
              ? [ne(chats.status, "cancelled")]
              : []),
          ),
        )
        .returning({
          id: chats.id,
          assistantCheckpointRevision: chats.assistantCheckpointRevision,
        });

      chatFinalized = Boolean(updatedChat);
      if (updatedChat && shadowScope && terminalStatus && message) {
        await appendTerminalSettlement(tx, {
          chatId: data.chatId,
          tenantId: shadowScope.tenantId,
          workflowRunId,
          assistantMessageId: message.id,
          terminalStatus,
          appliedCheckpointRevision: updatedChat.assistantCheckpointRevision,
        });
      }
    }

    return status === "conflict"
      ? { status }
      : { status, message: message!, chatFinalized };
  });
}

export async function getChatMessageById(messageId: string) {
  return db.query.chatMessages.findFirst({
    where: eq(chatMessages.id, messageId),
  });
}

export async function getChatMessageByIdForChat(
  messageId: string,
  chatId: string,
) {
  return db.query.chatMessages.findFirst({
    where: and(eq(chatMessages.id, messageId), eq(chatMessages.chatId, chatId)),
  });
}

export async function getChatMessages(chatId: string) {
  return db.query.chatMessages.findMany({
    where: eq(chatMessages.chatId, chatId),
    orderBy: [chatMessages.createdAt, chatMessages.id],
  });
}

type DeleteChatMessageAndFollowingResult =
  | { status: "not_found" }
  | { status: "not_user_message" }
  | { status: "managed_task_root" }
  | { status: "deleted"; deletedMessageIds: string[] };

export async function deleteChatMessageAndFollowing(
  chatId: string,
  messageId: string,
  options?: { preserveManagedTaskRoot?: boolean },
): Promise<DeleteChatMessageAndFollowingResult> {
  return db.transaction(async (tx) => {
    const orderedMessages = await tx
      .select({
        id: chatMessages.id,
        role: chatMessages.role,
      })
      .from(chatMessages)
      .where(eq(chatMessages.chatId, chatId))
      .orderBy(chatMessages.createdAt, chatMessages.id);

    const startIndex = orderedMessages.findIndex(
      (message) => message.id === messageId,
    );
    if (startIndex < 0) {
      return { status: "not_found" };
    }

    const targetMessage = orderedMessages[startIndex];
    if (!targetMessage || targetMessage.role !== "user") {
      return { status: "not_user_message" };
    }

    if (options?.preserveManagedTaskRoot && startIndex === 0) {
      return { status: "managed_task_root" };
    }

    const idsToDelete = orderedMessages
      .slice(startIndex)
      .map((message) => message.id);

    await tx
      .delete(chatMessages)
      .where(
        and(
          eq(chatMessages.chatId, chatId),
          inArray(chatMessages.id, idsToDelete),
        ),
      );

    const [latestAssistantMessage] = await tx
      .select({ createdAt: chatMessages.createdAt })
      .from(chatMessages)
      .where(
        and(
          eq(chatMessages.chatId, chatId),
          eq(chatMessages.role, "assistant"),
        ),
      )
      .orderBy(desc(chatMessages.createdAt), desc(chatMessages.id))
      .limit(1);

    await tx
      .update(chats)
      .set({
        lastAssistantMessageAt: latestAssistantMessage?.createdAt ?? null,
        updatedAt: new Date(),
      })
      .where(eq(chats.id, chatId));

    return {
      status: "deleted",
      deletedMessageIds: idsToDelete,
    };
  });
}

export async function isFirstChatMessage(chatId: string, messageId: string) {
  const rows = await db
    .select({ id: chatMessages.id })
    .from(chatMessages)
    .where(eq(chatMessages.chatId, chatId))
    .orderBy(chatMessages.createdAt, chatMessages.id)
    .limit(2);

  return rows.length === 1 && rows[0]?.id === messageId;
}

export async function markChatRead(
  data: Pick<NewChatRead, "userId" | "chatId">,
) {
  const now = new Date();
  const [chatRead] = await db
    .insert(chatReads)
    .values({
      userId: data.userId,
      chatId: data.chatId,
      lastReadAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [chatReads.userId, chatReads.chatId],
      set: {
        lastReadAt: now,
        updatedAt: now,
      },
    })
    .returning();

  return chatRead;
}

/** Preserve the manual/backup or unrelated run marker when a late agent
 * lifecycle callback arrives. This is metadata integrity, not provider
 * dispatch admission (some provider paths do not invoke the callback).
 * Existing same-workflow command replacement remains compatible. */
export async function recordOwnedActiveSandboxCommand(params: {
  sessionId: string;
  userId: string;
  chatId: string;
  workflowRunId: string;
  command: Pick<
    NonNullable<Session["activeSandboxCommand"]>,
    "cmdId" | "command" | "cwd" | "startedAt"
  >;
}): Promise<boolean> {
  if (
    !params.command.cmdId ||
    params.command.cmdId.startsWith("manual-op:") ||
    params.command.cmdId.startsWith("autosave:")
  )
    return false;
  const now = new Date();
  const [updated] = await db
    .update(sessions)
    .set({
      activeSandboxCommand: {
        ...params.command,
        workflowRunId: params.workflowRunId,
      },
      lastActivityAt: now,
      updatedAt: now,
    })
    .where(
      and(
        eq(sessions.id, params.sessionId),
        eq(sessions.userId, params.userId),
        ne(sessions.status, "archived"),
        or(
          isNull(sessions.lifecycleState),
          ne(sessions.lifecycleState, "hibernating"),
        ),
        or(
          isNull(sessions.lifecycleRunId),
          notLike(sessions.lifecycleRunId, "verified-cleanup:%"),
        ),
        // An exact active pointer also covers legacy idle rows whose run status
        // was not backfilled. A cancelled/other-chat pointer is never authority.
        sql`exists (
      select 1 from ${chats}
      where ${chats.id} = ${params.chatId}
        and ${chats.sessionId} = ${sessions.id}
        and ${chats.activeStreamId} = ${params.workflowRunId}
        and ${chats.status} is distinct from 'cancelled'
    )`,
        or(
          isNull(sessions.activeSandboxCommand),
          and(
            sql`${sessions.activeSandboxCommand}->>'workflowRunId' = ${params.workflowRunId}`,
            sql`${sessions.activeSandboxCommand}->>'cmdId' not like 'manual-op:%'`,
            sql`${sessions.activeSandboxCommand}->>'cmdId' not like 'autosave:%'`,
          ),
        ),
      ),
    )
    .returning({ id: sessions.id });
  return Boolean(updated);
}

/** A late stop must never clear another workflow's active command record. */
export async function clearOwnedActiveSandboxCommand(params: {
  sessionId: string;
  userId: string;
  workflowRunId: string;
  cmdId: string;
  touchActivity?: boolean;
}): Promise<void> {
  if (
    params.cmdId.startsWith("manual-op:") ||
    params.cmdId.startsWith("autosave:")
  )
    return;
  const now = new Date();
  await db
    .update(sessions)
    .set({
      activeSandboxCommand: null,
      ...(params.touchActivity ? { lastActivityAt: now, updatedAt: now } : {}),
    })
    .where(
      and(
        eq(sessions.id, params.sessionId),
        eq(sessions.userId, params.userId),
        sql`${sessions.activeSandboxCommand}->>'workflowRunId' = ${params.workflowRunId}`,
        sql`${sessions.activeSandboxCommand}->>'cmdId' = ${params.cmdId}`,
      ),
    );
}
