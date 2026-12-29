import "server-only";
import type {
  BoxdAllocationScope,
  BoxdCreatedCandidate,
} from "@entry-agents/sandbox";
import {
  dispatchArchiveEvidence,
  dispatchDigest,
  type SandboxDispatchEvidence,
} from "@/lib/sandbox/dispatch-evidence";
import { and, eq, gt, lte, inArray } from "drizzle-orm";
import { db } from "./client";
import {
  type NewSession,
  projects,
  sandboxAdmissions,
  sessions,
  users,
} from "./schema";
import { shouldAutoRevertToFree } from "@/lib/billing/plans";
import {
  getSandboxPlanPolicy,
  getSandboxRuntimeHandle,
  hasSandboxAdmissionWriter,
} from "@/lib/billing/sandbox-limits";
import {
  assessSandboxAdmission,
  SANDBOX_QUEUE_MAX_WAIT_MS,
} from "@/lib/sandbox/admission-policy";
import {
  SandboxAdmissionRecoveryRequiredError,
  SandboxCapacityQueuedError,
  SandboxAdmissionCancelledError,
} from "@/lib/sandbox/admission-errors";
import { SandboxCapacityUnavailableError } from "@/lib/sandbox/capacity-error";

export type SandboxAdmissionReservation = {
  id: string;
  token: string;
  userId: string;
  sessionId: string;
  machineName: string;
  requestedVcpus: number;
  expectedLifecycleVersion: number;
  expectedRuntimeHandle: string | null;
  workspaceFingerprint: string;
};

type WorkspaceIdentity = Pick<
  typeof sessions.$inferSelect,
  | "projectId"
  | "repoOwner"
  | "repoName"
  | "cloneUrl"
  | "branch"
  | "isNewBranch"
  | "prNumber"
  | "kind"
  | "readOnlyGithub"
  | "sandboxState"
  | "snapshotUrl"
  | "sandboxProvisioningRunId"
>;

/** Fields that determine which disk, checkout and owner the provider may use.
 * A branch/project edit does not necessarily increment lifecycleVersion. */
export function sandboxAdmissionWorkspaceFingerprint(
  session: WorkspaceIdentity,
): string {
  return JSON.stringify([
    session.projectId ?? null,
    session.repoOwner ?? null,
    session.repoName ?? null,
    session.cloneUrl ?? null,
    session.branch ?? null,
    session.isNewBranch ?? false,
    session.prNumber ?? null,
    session.kind ?? "interactive",
    session.readOnlyGithub ?? false,
    session.sandboxState?.type ?? null,
    session.sandboxState?.type === "boxd"
      ? (session.sandboxState.machineName ?? null)
      : null,
    session.snapshotUrl ?? null,
    session.sandboxProvisioningRunId ?? null,
  ]);
}

export type SandboxWorkspacePublicationFence = Pick<
  SandboxAdmissionReservation,
  | "userId"
  | "sessionId"
  | "expectedLifecycleVersion"
  | "expectedRuntimeHandle"
  | "workspaceFingerprint"
>;

export function sandboxWorkspacePublicationFence(
  session: WorkspaceIdentity &
    Pick<typeof sessions.$inferSelect, "id" | "userId" | "lifecycleVersion">,
): SandboxWorkspacePublicationFence {
  return {
    userId: session.userId,
    sessionId: session.id,
    expectedLifecycleVersion: session.lifecycleVersion,
    expectedRuntimeHandle: getSandboxRuntimeHandle(session.sandboxState),
    workspaceFingerprint: sandboxAdmissionWorkspaceFingerprint(session),
  };
}

function matchesReservationWorkspace(
  session: typeof sessions.$inferSelect,
  reservation: SandboxWorkspacePublicationFence,
): boolean {
  return (
    session.status !== "archived" &&
    !["archived", "hibernating", "migrating"].includes(
      session.lifecycleState ?? "",
    ) &&
    session.lifecycleVersion === reservation.expectedLifecycleVersion &&
    getSandboxRuntimeHandle(session.sandboxState) ===
      reservation.expectedRuntimeHandle &&
    sandboxAdmissionWorkspaceFingerprint(session) ===
      reservation.workspaceFingerprint
  );
}

/** All fresh allocation ingress must use this transaction BEFORE provider IO.
 * User row lock serializes queue sequence + occupancy + grant. Reservation
 * survives provider timeouts and process crashes; never infer provider absence. */
export async function requestSandboxAdmission(input: {
  userId: string;
  sessionId: string;
  requestedVcpus: number;
  machineName: string;
  expectedLifecycleVersion: number;
  expectedRuntimeHandle: string | null;
  expectedWorkspaceFingerprint?: string;
  expectedQueueId?: string;
  queueOnCapacity?: boolean;
}): Promise<SandboxAdmissionReservation> {
  const result = await db.transaction(async (tx) => {
    const [user] = await tx
      .select({
        plan: users.plan,
        isAdmin: users.isAdmin,
        billingCycleAnchor: users.billingCycleAnchor,
      })
      .from(users)
      .where(eq(users.id, input.userId))
      .for("update");
    if (!user) throw new Error("Sandbox admission user not found");
    const [session] = await tx
      .select()
      .from(sessions)
      .where(
        and(
          eq(sessions.id, input.sessionId),
          eq(sessions.userId, input.userId),
        ),
      )
      .for("update");
    if (
      !session ||
      session.status === "archived" ||
      ["archived", "hibernating", "migrating"].includes(
        session.lifecycleState ?? "",
      ) ||
      (input.expectedWorkspaceFingerprint !== undefined &&
        sandboxAdmissionWorkspaceFingerprint(session) !==
          input.expectedWorkspaceFingerprint) ||
      session.lifecycleVersion !== input.expectedLifecycleVersion ||
      getSandboxRuntimeHandle(session.sandboxState) !==
        input.expectedRuntimeHandle
    ) {
      throw new Error(
        "Workspace changed during sandbox admission; retry from current workspace state",
      );
    }
    const now = new Date();
    const effectivePlan =
      !user.isAdmin &&
      shouldAutoRevertToFree(user.plan, user.billingCycleAnchor, now.getTime())
        ? "free"
        : user.plan;
    const policy = getSandboxPlanPolicy(effectivePlan, user.isAdmin);
    await tx
      .delete(sandboxAdmissions)
      .where(
        and(
          eq(sandboxAdmissions.userId, input.userId),
          eq(sandboxAdmissions.status, "waiting"),
          lte(sandboxAdmissions.expiresAt, now),
        ),
      );
    // A downgrade can make an older waiting request mathematically impossible.
    // Cancel only those waiting rows; existing allocation reservations stay.
    await tx
      .delete(sandboxAdmissions)
      .where(
        and(
          eq(sandboxAdmissions.userId, input.userId),
          eq(sandboxAdmissions.status, "waiting"),
          gt(sandboxAdmissions.requestedVcpus, policy.maxConcurrentVcpus),
        ),
      );
    const [existing] = await tx
      .select()
      .from(sandboxAdmissions)
      .where(eq(sandboxAdmissions.sessionId, input.sessionId));
    if (input.expectedQueueId && existing?.id !== input.expectedQueueId)
      return { status: "expired" } as const;
    if (existing && input.queueOnCapacity === false && !input.expectedQueueId)
      return { status: "not-queued" } as const;
    if (existing && existing.status !== "waiting") {
      if (
        existing.status === "reserved" &&
        now.getTime() - existing.updatedAt.getTime() > 10 * 60_000
      ) {
        await tx
          .update(sandboxAdmissions)
          .set({ status: "uncertain", updatedAt: now })
          .where(
            and(
              eq(sandboxAdmissions.id, existing.id),
              eq(sandboxAdmissions.status, "reserved"),
            ),
          );
        return { status: "uncertain", id: existing.id, position: 0 } as const;
      }
      return { status: existing.status, id: existing.id, position: 0 } as const;
    }
    if (
      !Number.isInteger(input.requestedVcpus) ||
      input.requestedVcpus < 1 ||
      input.requestedVcpus > policy.maxConcurrentVcpus
    ) {
      if (existing)
        await tx
          .delete(sandboxAdmissions)
          .where(
            and(
              eq(sandboxAdmissions.id, existing.id),
              eq(sandboxAdmissions.status, "waiting"),
            ),
          );
      return { status: "impossible" } as const;
    }
    const id = existing?.id ?? crypto.randomUUID();
    if (!existing) {
      await tx.insert(sandboxAdmissions).values({
        id,
        sessionId: input.sessionId,
        userId: input.userId,
        status: "waiting",
        requestedVcpus: input.requestedVcpus,
        expiresAt: new Date(now.getTime() + SANDBOX_QUEUE_MAX_WAIT_MS),
      });
    } else if (existing.requestedVcpus !== input.requestedVcpus) {
      // Keep FIFO ordering while safely applying a changed VM size request.
      await tx
        .update(sandboxAdmissions)
        .set({ requestedVcpus: input.requestedVcpus, updatedAt: now })
        .where(eq(sandboxAdmissions.id, id));
    }
    const all = await tx
      .select()
      .from(sandboxAdmissions)
      .where(eq(sandboxAdmissions.userId, input.userId));
    const allSessions = await tx
      .select({
        id: sessions.id,
        status: sessions.status,
        sandboxState: sessions.sandboxState,
        projectId: sessions.projectId,
        activeSandboxCommand: sessions.activeSandboxCommand,
        sandboxProvisioningRunId: sessions.sandboxProvisioningRunId,
        lifecycleState: sessions.lifecycleState,
      })
      .from(sessions)
      .where(eq(sessions.userId, input.userId));
    // A legacy alias with the exact provider name must not be bootstrapped
    // or resized as a supposedly fresh allocation for a different session.
    if (
      allSessions.some(
        (other) =>
          other.id !== input.sessionId &&
          other.sandboxState?.type === "boxd" &&
          other.sandboxState.machineName === input.machineName,
      )
    ) {
      await tx
        .delete(sandboxAdmissions)
        .where(
          and(
            eq(sandboxAdmissions.id, id),
            eq(sandboxAdmissions.status, "waiting"),
          ),
        );
      return { status: "uncertain" } as const;
    }
    const sizeRows = await tx
      .select({
        id: projects.id,
        size: projects.sandboxSize,
        tier: projects.sandboxTier,
      })
      .from(projects)
      .where(eq(projects.userId, input.userId));
    const sizes = new Map(
      sizeRows.map((p) => [
        p.id,
        p.size === "4x16" ? 4 : p.size === "2x8" || p.tier === "heavy" ? 2 : 1,
      ]),
    );
    const nameToHandle = new Map<string, string>();
    for (const row of allSessions) {
      const handle = getSandboxRuntimeHandle(row.sandboxState);
      const state = row.sandboxState;
      if (handle && state?.type === "boxd" && state.machineName)
        nameToHandle.set(state.machineName, handle);
    }
    const physicalSessions = allSessions.map((row) => {
      const state = row.sandboxState;
      const name = state?.type === "boxd" ? state.machineName : undefined;
      // The requesting session's exact name-only identity and its prospective
      // allocation are the same named provider object; the reservation counts
      // it once. Other aliases and actual IDs still count conservatively.
      const runtime = getSandboxRuntimeHandle(state);
      const ownExactName =
        row.id === input.sessionId &&
        name === input.machineName &&
        !runtime &&
        !nameToHandle.has(name);
      const handle =
        runtime ??
        (name && !ownExactName
          ? (nameToHandle.get(name) ?? `boxd-name:${name}`)
          : null);
      const allocated =
        state?.type === "boxd" ? state.allocatedVcpus : undefined;
      return {
        id: row.id,
        handle,
        vcpus: Math.max(
          // Unknown pre-migration Boxd handles may belong to an old 4-vCPU
          // plan; fail conservatively until a provider reconnect records size.
          allocated ?? (handle && state?.type === "boxd" ? 4 : 1),
          (row.projectId && sizes.get(row.projectId)) || 1,
        ),
        hasLegacyWriter: hasSandboxAdmissionWriter(row),
      };
    });
    const decision = assessSandboxAdmission({
      now,
      requestId: id,
      rows: all,
      physicalSessions,
      maxVms: policy.maxConcurrentActiveVms,
      maxVcpus: policy.maxConcurrentVcpus,
    });
    if (
      decision.status !== "admit" &&
      input.queueOnCapacity === false &&
      !existing
    ) {
      await tx
        .delete(sandboxAdmissions)
        .where(
          and(
            eq(sandboxAdmissions.id, id),
            eq(sandboxAdmissions.status, "waiting"),
          ),
        );
      return { status: "not-queued" } as const;
    }
    if (decision.status !== "admit")
      return {
        status: decision.status,
        id,
        position: "position" in decision ? decision.position : 0,
      } as const;
    const token = crypto.randomUUID();
    const [granted] = await tx
      .update(sandboxAdmissions)
      .set({
        status: "reserved",
        ownerToken: token,
        machineName: input.machineName,
        dispatchEvidence: {
          version: 1,
          phase: "reserved",
          workspaceDigest: dispatchDigest(
            sandboxAdmissionWorkspaceFingerprint({
              ...session,
              sandboxProvisioningRunId: null,
            }),
          ),
          originRunId: session.sandboxProvisioningRunId ?? null,
          expectedLifecycleVersion: session.lifecycleVersion,
          expectedRuntimeHandle: getSandboxRuntimeHandle(session.sandboxState),
          archive: dispatchArchiveEvidence({
            userId: session.userId,
            sessionId: session.id,
            projectId: session.projectId,
            snapshotUrl: session.snapshotUrl,
            snapshotSizeBytes: session.snapshotSizeBytes,
          }),
          provider: null,
          dispatchedAt: null,
          candidate: null,
        } satisfies SandboxDispatchEvidence,
        updatedAt: now,
      })
      .where(
        and(
          eq(sandboxAdmissions.id, id),
          eq(sandboxAdmissions.status, "waiting"),
        ),
      )
      .returning({ id: sandboxAdmissions.id });
    if (!granted) throw new Error("Sandbox admission ownership changed");
    return {
      status: "admit",
      reservation: {
        id,
        token,
        userId: input.userId,
        sessionId: input.sessionId,
        machineName: input.machineName,
        requestedVcpus: input.requestedVcpus,
        expectedLifecycleVersion: input.expectedLifecycleVersion,
        expectedRuntimeHandle: input.expectedRuntimeHandle,
        workspaceFingerprint: sandboxAdmissionWorkspaceFingerprint(session),
      },
    } as const;
  });
  if (result.status === "admit") return result.reservation;
  if (result.status === "uncertain")
    throw new SandboxAdmissionRecoveryRequiredError();
  if (result.status === "not-queued")
    throw new SandboxCapacityUnavailableError(
      "Workspace capacity is occupied or held by an unconfirmed previous workspace. Retry after capacity is released.",
    );
  if (result.status === "impossible")
    throw new SandboxCapacityUnavailableError(
      "Requested workspace size exceeds your current plan capacity.",
    );
  if (result.status === "expired") throw new SandboxAdmissionCancelledError();
  throw new SandboxCapacityQueuedError(result.id, result.position ?? 0);
}

/** The allocation must still have the same owner before provider dispatch. */
export async function assertSandboxAdmissionOwner(
  reservation: SandboxAdmissionReservation,
): Promise<void> {
  const owned = await db.transaction(async (tx) => {
    await tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, reservation.userId))
      .for("update");
    const [session] = await tx
      .select()
      .from(sessions)
      .where(
        and(
          eq(sessions.id, reservation.sessionId),
          eq(sessions.userId, reservation.userId),
        ),
      )
      .for("update");
    if (!session || !matchesReservationWorkspace(session, reservation))
      return false;
    const otherSessions = await tx
      .select({ id: sessions.id, sandboxState: sessions.sandboxState })
      .from(sessions)
      .where(eq(sessions.userId, reservation.userId));
    if (
      otherSessions.some(
        (other) =>
          other.id !== reservation.sessionId &&
          other.sandboxState?.type === "boxd" &&
          other.sandboxState.machineName === reservation.machineName,
      )
    )
      return false;
    const [row] = await tx
      .select({ id: sandboxAdmissions.id })
      .from(sandboxAdmissions)
      .where(
        and(
          eq(sandboxAdmissions.id, reservation.id),
          eq(sandboxAdmissions.ownerToken, reservation.token),
          eq(sandboxAdmissions.status, "reserved"),
        ),
      )
      .for("update");
    return Boolean(row);
  });
  if (!owned)
    throw new Error(
      "Sandbox admission ownership or workspace changed before provider dispatch",
    );
}

/** Commit a one-way dispatch marker while the exact reservation still
 * owns the current workspace. A replay cannot cross create twice. */
export async function beginSandboxAllocationDispatch(
  reservation: SandboxAdmissionReservation,
  provider: BoxdAllocationScope,
): Promise<void> {
  const began = await db.transaction(async (tx) => {
    await tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, reservation.userId))
      .for("update");
    const [session] = await tx
      .select()
      .from(sessions)
      .where(
        and(
          eq(sessions.id, reservation.sessionId),
          eq(sessions.userId, reservation.userId),
        ),
      )
      .for("update");
    if (!session || !matchesReservationWorkspace(session, reservation))
      return false;
    const ownerSessions = await tx
      .select({ id: sessions.id, sandboxState: sessions.sandboxState })
      .from(sessions)
      .where(eq(sessions.userId, reservation.userId));
    if (
      ownerSessions.some(
        (other) =>
          other.id !== reservation.sessionId &&
          other.sandboxState?.type === "boxd" &&
          other.sandboxState.machineName === reservation.machineName,
      )
    )
      return false;
    const where = and(
      eq(sandboxAdmissions.id, reservation.id),
      eq(sandboxAdmissions.userId, reservation.userId),
      eq(sandboxAdmissions.sessionId, reservation.sessionId),
      eq(sandboxAdmissions.machineName, reservation.machineName),
      eq(sandboxAdmissions.ownerToken, reservation.token),
      eq(sandboxAdmissions.status, "reserved"),
    );
    const [row] = await tx
      .select()
      .from(sandboxAdmissions)
      .where(where)
      .for("update");
    const evidence = row?.dispatchEvidence;
    if (
      !evidence ||
      evidence.phase !== "reserved" ||
      evidence.workspaceDigest !==
        dispatchDigest(
          sandboxAdmissionWorkspaceFingerprint({
            ...session,
            sandboxProvisioningRunId: null,
          }),
        )
    )
      return false;
    const [saved] = await tx
      .update(sandboxAdmissions)
      .set({
        dispatchEvidence: {
          ...evidence,
          phase: "dispatching",
          provider,
          dispatchedAt: new Date().toISOString(),
        },
        updatedAt: new Date(),
      })
      .where(where)
      .returning({ id: sandboxAdmissions.id });
    return Boolean(saved);
  });
  if (!began)
    throw new Error(
      "Sandbox dispatch receipt is unavailable or already dispatched",
    );
}

/** Record the actual create response before touching the machine. Even when
 * a later lifecycle change or timeout made the receipt uncertain, retain
 * the candidate identity under the original owner token. */
export async function recordSandboxAllocationCandidate(
  reservation: SandboxAdmissionReservation,
  candidate: BoxdCreatedCandidate,
): Promise<void> {
  if (
    !candidate.machineId ||
    candidate.machineId.length > 256 ||
    typeof candidate.machineName !== "string" ||
    candidate.machineName.length > 256
  )
    throw new Error("Boxd create response identity does not match reservation");
  const recorded = await db.transaction(async (tx) => {
    await tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, reservation.userId))
      .for("update");
    await tx
      .select({ id: sessions.id })
      .from(sessions)
      .where(
        and(
          eq(sessions.id, reservation.sessionId),
          eq(sessions.userId, reservation.userId),
        ),
      )
      .for("update");
    const where = and(
      eq(sandboxAdmissions.id, reservation.id),
      eq(sandboxAdmissions.userId, reservation.userId),
      eq(sandboxAdmissions.sessionId, reservation.sessionId),
      eq(sandboxAdmissions.machineName, reservation.machineName),
      eq(sandboxAdmissions.ownerToken, reservation.token),
      inArray(sandboxAdmissions.status, ["reserved", "uncertain"]),
    );
    const [row] = await tx
      .select()
      .from(sandboxAdmissions)
      .where(where)
      .for("update");
    const evidence = row?.dispatchEvidence;
    if (!evidence || evidence.version !== 1) return false;
    if (evidence.phase === "candidate-returned")
      return Boolean(
        evidence.candidate &&
        evidence.candidate.machineId === candidate.machineId &&
        evidence.candidate.machineName === candidate.machineName &&
        evidence.candidate.observedVcpus === candidate.observedVcpus &&
        evidence.candidate.observedMemoryBytes ===
          candidate.observedMemoryBytes &&
        evidence.candidate.organizationDigest ===
          candidate.organizationDigest &&
        evidence.candidate.organizationScope === candidate.organizationScope,
      );
    if (evidence.phase !== "dispatching") return false;
    const [saved] = await tx
      .update(sandboxAdmissions)
      .set({
        dispatchEvidence: {
          ...evidence,
          phase: "candidate-returned",
          candidate,
        },
        updatedAt: new Date(),
      })
      .where(where)
      .returning({ id: sandboxAdmissions.id });
    return Boolean(saved);
  });
  if (!recorded)
    throw new Error("Boxd candidate receipt could not be recorded");
  if (candidate.machineName !== reservation.machineName)
    throw new Error("Boxd create response identity does not match reservation");
  // Evidence survives a stale lifecycle change, but setup must not continue.
  await assertSandboxAdmissionOwner(reservation);
}

/** Pre-dispatch failure is the only safe release without a committed handle. */
export async function releaseUndispatchedSandboxAdmission(
  reservation: SandboxAdmissionReservation,
): Promise<void> {
  await db.transaction(async (tx) => {
    const where = and(
      eq(sandboxAdmissions.id, reservation.id),
      eq(sandboxAdmissions.ownerToken, reservation.token),
      eq(sandboxAdmissions.userId, reservation.userId),
      eq(sandboxAdmissions.sessionId, reservation.sessionId),
      eq(sandboxAdmissions.status, "reserved"),
    );
    const [row] = await tx
      .select()
      .from(sandboxAdmissions)
      .where(where)
      .for("update");
    // A legacy receipt or a committed dispatch marker cannot be released
    // solely because a caller believes provider IO did not happen.
    if (row?.dispatchEvidence?.phase !== "reserved") return;
    await tx.delete(sandboxAdmissions).where(where);
  });
}

export async function markSandboxAdmissionUncertain(
  reservation: SandboxAdmissionReservation,
): Promise<void> {
  await db
    .update(sandboxAdmissions)
    .set({ status: "uncertain", updatedAt: new Date() })
    .where(
      and(
        eq(sandboxAdmissions.id, reservation.id),
        eq(sandboxAdmissions.ownerToken, reservation.token),
        eq(sandboxAdmissions.status, "reserved"),
      ),
    );
}

/** Publish the verified physical identity and release the reservation in one
 * transaction. A stale workspace version, branch, owner or runtime reference
 * leaves the reservation intact for recovery; never overwrite newer work. */
export async function publishSandboxAdmission(
  reservation: SandboxAdmissionReservation,
  data: Partial<Omit<NewSession, "id" | "userId" | "createdAt">>,
): Promise<typeof sessions.$inferSelect | undefined> {
  const state = data.sandboxState;
  if (
    !state ||
    state.type !== "boxd" ||
    !getSandboxRuntimeHandle(state) ||
    state.machineName !== reservation.machineName ||
    (state.allocatedVcpus !== undefined &&
      state.allocatedVcpus !== reservation.requestedVcpus) ||
    data.lifecycleVersion !== reservation.expectedLifecycleVersion + 1
  )
    return undefined;
  return db.transaction(async (tx) => {
    await tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, reservation.userId))
      .for("update");
    const [session] = await tx
      .select()
      .from(sessions)
      .where(
        and(
          eq(sessions.id, reservation.sessionId),
          eq(sessions.userId, reservation.userId),
        ),
      )
      .for("update");
    if (!session || !matchesReservationWorkspace(session, reservation))
      return undefined;
    const [owned] = await tx
      .select({
        id: sandboxAdmissions.id,
        dispatchEvidence: sandboxAdmissions.dispatchEvidence,
      })
      .from(sandboxAdmissions)
      .where(
        and(
          eq(sandboxAdmissions.id, reservation.id),
          eq(sandboxAdmissions.ownerToken, reservation.token),
          eq(sandboxAdmissions.userId, reservation.userId),
          eq(sandboxAdmissions.sessionId, reservation.sessionId),
          eq(sandboxAdmissions.machineName, reservation.machineName),
          inArray(sandboxAdmissions.status, ["reserved", "uncertain"]),
        ),
      )
      .for("update");
    // Every newly admitted publication must have a successful direct create
    // receipt. Reserved/legacy/dispatch-only rows are ambiguous and cannot
    // adopt an object merely because its stable name matches.
    if (
      owned?.dispatchEvidence?.phase !== "candidate-returned" ||
      owned.dispatchEvidence.candidate?.machineId !== state.machineId ||
      owned.dispatchEvidence.candidate?.machineName !== state.machineName
    )
      return undefined;
    const providerHandle = getSandboxRuntimeHandle(state);
    const otherSessions = await tx
      .select({ id: sessions.id, sandboxState: sessions.sandboxState })
      .from(sessions)
      .where(eq(sessions.userId, reservation.userId));
    if (
      otherSessions.some(
        (other) =>
          other.id !== reservation.sessionId &&
          (getSandboxRuntimeHandle(other.sandboxState) === providerHandle ||
            (other.sandboxState?.type === "boxd" &&
              other.sandboxState.machineName === reservation.machineName)),
      )
    )
      return undefined;
    const [published] = await tx
      .update(sessions)
      .set({ ...data, updatedAt: new Date() })
      .where(
        and(
          eq(sessions.id, reservation.sessionId),
          eq(sessions.userId, reservation.userId),
          eq(sessions.lifecycleVersion, reservation.expectedLifecycleVersion),
        ),
      )
      .returning();
    if (!published) return undefined;
    const [released] = await tx
      .delete(sandboxAdmissions)
      .where(
        and(
          eq(sandboxAdmissions.id, reservation.id),
          eq(sandboxAdmissions.ownerToken, reservation.token),
          eq(sandboxAdmissions.userId, reservation.userId),
          eq(sandboxAdmissions.sessionId, reservation.sessionId),
          eq(sandboxAdmissions.machineName, reservation.machineName),
          inArray(sandboxAdmissions.status, ["reserved", "uncertain"]),
        ),
      )
      .returning({ id: sandboxAdmissions.id });
    if (!released)
      throw new Error("Sandbox reservation ownership changed during publish");
    return published;
  });
}

/** Reconnect/attach does not allocate capacity but it may not publish a stale
 * physical handle or destination. Check both target and source under the same
 * per-user lock; an in-flight fresh allocation must never be overwritten. */
export async function publishExistingSandbox(
  fence: SandboxWorkspacePublicationFence,
  data: Partial<Omit<NewSession, "id" | "userId" | "createdAt">>,
  source?: SandboxWorkspacePublicationFence,
): Promise<typeof sessions.$inferSelect | undefined> {
  const state = data.sandboxState;
  const expectedHandle = source
    ? source.expectedRuntimeHandle
    : fence.expectedRuntimeHandle;
  if (
    !state ||
    data.lifecycleVersion !== fence.expectedLifecycleVersion + 1 ||
    getSandboxRuntimeHandle(state) !== expectedHandle ||
    (state.type === "boxd" && !expectedHandle) ||
    (source &&
      (source.userId !== fence.userId ||
        source.sessionId === fence.sessionId ||
        !expectedHandle))
  )
    return undefined;
  return db.transaction(async (tx) => {
    const [user] = await tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, fence.userId))
      .for("update");
    if (!user) return undefined;
    const [target] = await tx
      .select()
      .from(sessions)
      .where(
        and(
          eq(sessions.id, fence.sessionId),
          eq(sessions.userId, fence.userId),
        ),
      )
      .for("update");
    if (!target || !matchesReservationWorkspace(target, fence))
      return undefined;
    if (source) {
      const [owner] = await tx
        .select()
        .from(sessions)
        .where(
          and(
            eq(sessions.id, source.sessionId),
            eq(sessions.userId, fence.userId),
          ),
        )
        .for("update");
      if (!owner || !matchesReservationWorkspace(owner, source))
        return undefined;
    }
    const [allocation] = await tx
      .select({ status: sandboxAdmissions.status })
      .from(sandboxAdmissions)
      .where(
        and(
          eq(sandboxAdmissions.sessionId, fence.sessionId),
          eq(sandboxAdmissions.userId, fence.userId),
        ),
      )
      .for("update");
    if (allocation) return undefined;
    const [published] = await tx
      .update(sessions)
      .set({ ...data, updatedAt: new Date() })
      .where(
        and(
          eq(sessions.id, fence.sessionId),
          eq(sessions.userId, fence.userId),
          eq(sessions.lifecycleVersion, fence.expectedLifecycleVersion),
        ),
      )
      .returning();
    return published;
  });
}

export async function getSandboxAdmissionBySessionId(input: {
  userId: string;
  sessionId: string;
}) {
  const rows = await db
    .select()
    .from(sandboxAdmissions)
    .where(eq(sandboxAdmissions.userId, input.userId));
  const now = Date.now();
  const valid = rows.filter(
    (row) => row.status !== "waiting" || row.expiresAt.getTime() > now,
  );
  const row = valid.find((r) => r.sessionId === input.sessionId);
  if (!row) return null;
  return {
    queueId: row.id,
    status: row.status,
    position:
      row.status === "waiting"
        ? valid.filter(
            (r) => r.status === "waiting" && r.sequence <= row.sequence,
          ).length
        : 0,
    expiresAt: row.status === "waiting" ? row.expiresAt : null,
  };
}
export async function cancelSandboxAdmission(input: {
  userId: string;
  sessionId: string;
  queueId: string;
}): Promise<boolean> {
  return db.transaction(async (tx) => {
    await tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, input.userId))
      .for("update");
    const [deleted] = await tx
      .delete(sandboxAdmissions)
      .where(
        and(
          eq(sandboxAdmissions.id, input.queueId),
          eq(sandboxAdmissions.sessionId, input.sessionId),
          eq(sandboxAdmissions.userId, input.userId),
          eq(sandboxAdmissions.status, "waiting"),
        ),
      )
      .returning({ id: sandboxAdmissions.id });
    return Boolean(deleted);
  });
}
