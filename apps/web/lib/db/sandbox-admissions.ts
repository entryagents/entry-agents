import "server-only";
import { and, eq, gt, lte, inArray } from "drizzle-orm";
import { db } from "./client";
import { projects, sandboxAdmissions, sessions, users } from "./schema";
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
};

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
  expectedQueueId?: string;
  queueOnCapacity?: boolean;
}): Promise<SandboxAdmissionReservation> {
  const result = await db.transaction(async (tx) => {
    const [user] = await tx
      .select({ plan: users.plan, isAdmin: users.isAdmin })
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
      session.lifecycleVersion !== input.expectedLifecycleVersion ||
      getSandboxRuntimeHandle(session.sandboxState) !==
        input.expectedRuntimeHandle
    ) {
      throw new Error(
        "Workspace changed during sandbox admission; retry from current workspace state",
      );
    }
    const now = new Date();
    const policy = getSandboxPlanPolicy(user.plan, user.isAdmin);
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
      .select()
      .from(sessions)
      .where(eq(sessions.userId, input.userId));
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
      },
    } as const;
  });
  if (result.status === "admit") return result.reservation;
  if (result.status === "uncertain")
    throw new SandboxAdmissionRecoveryRequiredError();
  if (result.status === "not-queued")
    throw new SandboxCapacityUnavailableError(
      "All available workspace capacity is occupied; retry when a workspace finishes.",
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
  const [row] = await db
    .select({ id: sandboxAdmissions.id })
    .from(sandboxAdmissions)
    .where(
      and(
        eq(sandboxAdmissions.id, reservation.id),
        eq(sandboxAdmissions.ownerToken, reservation.token),
        eq(sandboxAdmissions.status, "reserved"),
      ),
    );
  if (!row)
    throw new Error(
      "Sandbox admission ownership changed before provider dispatch",
    );
}

/** Pre-dispatch failure is the only safe release without a committed handle. */
export async function releaseUndispatchedSandboxAdmission(
  reservation: SandboxAdmissionReservation,
): Promise<void> {
  await db
    .delete(sandboxAdmissions)
    .where(
      and(
        eq(sandboxAdmissions.id, reservation.id),
        eq(sandboxAdmissions.ownerToken, reservation.token),
        eq(sandboxAdmissions.status, "reserved"),
      ),
    );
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

/** Release only after the matching provider identity is durably published. */
export async function completeSandboxAdmission(
  reservation: SandboxAdmissionReservation,
  handle: string,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    await tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, reservation.userId))
      .for("update");
    const [session] = await tx
      .select({ state: sessions.sandboxState })
      .from(sessions)
      .where(
        and(
          eq(sessions.id, reservation.sessionId),
          eq(sessions.userId, reservation.userId),
        ),
      )
      .for("update");
    if (
      !session ||
      getSandboxRuntimeHandle(session.state) !== handle ||
      session.state?.type !== "boxd" ||
      session.state.machineName !== reservation.machineName
    )
      return false;
    const [deleted] = await tx
      .delete(sandboxAdmissions)
      .where(
        and(
          eq(sandboxAdmissions.id, reservation.id),
          eq(sandboxAdmissions.ownerToken, reservation.token),
          inArray(sandboxAdmissions.status, ["reserved", "uncertain"]),
        ),
      )
      .returning({ id: sandboxAdmissions.id });
    return Boolean(deleted);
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
