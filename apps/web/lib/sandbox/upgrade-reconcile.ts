import "server-only";

import {
  ACTIVE_CHAT_RUN_STATUSES,
  getSessionsByUserId,
  updateSession,
} from "@/lib/db/sessions";
import { and, eq, inArray, isNotNull, or } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { chats, sessions } from "@/lib/db/schema";
import { getSandboxAdmissionBusySessionIds } from "@/lib/billing/sandbox-limits";
import { DEFAULT_SANDBOX_TIMEOUT_MS } from "@/lib/sandbox/config";
import { clearSandboxState, isRetiredSandboxState } from "@/lib/sandbox/utils";
import { planUpgradeSandboxReconciliation } from "./upgrade-reconcile-plan";

/**
 * Automatically reconciles a user's sandboxes when they upgrade from Free to
 * a paid plan so no session stays stuck on a stale shared sandbox or a
 * 5-minute free-tier hibernation timer.
 */
export async function reconcileUserSandboxesOnPlanUpgrade(
  userId: string,
): Promise<void> {
  // Fail closed: no detachment based on incomplete session or run evidence.
  const rows = await Promise.all([
    getSessionsByUserId(userId, { includeAllKinds: true }),
    db
      .select({
        sessionId: chats.sessionId,
        status: chats.status,
        activeStreamId: chats.activeStreamId,
      })
      .from(chats)
      .innerJoin(sessions, eq(chats.sessionId, sessions.id))
      .where(
        and(
          eq(sessions.userId, userId),
          or(
            isNotNull(chats.activeStreamId),
            inArray(chats.status, [...ACTIVE_CHAT_RUN_STATUSES]),
          ),
        ),
      ),
  ]).catch(() => null);
  if (!rows || rows[0].length === 0) return;
  const [userSessions, activeRows] = rows;

  const nowMs = Date.now();
  const plan = planUpgradeSandboxReconciliation(
    userSessions,
    nowMs,
    getSandboxAdmissionBusySessionIds(activeRows),
  );
  if (
    plan.detachSessionIds.length === 0 &&
    plan.refreshTimeoutSessionIds.length === 0
  ) {
    return;
  }

  const sessionMap = new Map(userSessions.map((s) => [s.id, s]));

  await Promise.all([
    ...plan.detachSessionIds.map(async (sessionId) => {
      const target = sessionMap.get(sessionId);
      if (!target || isRetiredSandboxState(target.sandboxState)) return;
      // Every alias of this machine must still be idle. A target can have
      // started a new tool or run since the first read; do not detach then.
      const { getSandboxRuntimeHandle } =
        await import("@/lib/billing/sandbox-limits");
      const handle = getSandboxRuntimeHandle(target.sandboxState);
      if (!handle) return;
      const relatedIds = userSessions
        .filter((s) => getSandboxRuntimeHandle(s.sandboxState) === handle)
        .map((s) => s.id)
        .sort();
      await db
        .transaction(async (tx) => {
          const aliases = await tx
            .select()
            .from(sessions)
            .where(inArray(sessions.id, relatedIds))
            .orderBy(sessions.id)
            .for("update");
          if (
            aliases.length !== relatedIds.length ||
            aliases.some(
              (s) =>
                isRetiredSandboxState(s.sandboxState) ||
                getSandboxRuntimeHandle(s.sandboxState) !== handle ||
                s.activeSandboxCommand ||
                s.sandboxProvisioningRunId ||
                [
                  "provisioning",
                  "restoring",
                  "migrating",
                  "hibernating",
                ].includes(s.lifecycleState ?? ""),
            )
          )
            return;
          const active = await tx
            .select({ sessionId: chats.sessionId })
            .from(chats)
            .where(
              and(
                inArray(chats.sessionId, relatedIds),
                or(
                  isNotNull(chats.activeStreamId),
                  inArray(chats.status, [...ACTIVE_CHAT_RUN_STATUSES]),
                ),
              ),
            );
          if (active.length) return;
          await tx
            .update(sessions)
            .set({
              sandboxState: clearSandboxState(target.sandboxState),
              lifecycleState: target.status === "archived" ? "archived" : null,
              sandboxExpiresAt: null,
              hibernateAfter: null,
              lifecycleError: null,
              updatedAt: new Date(),
            })
            .where(eq(sessions.id, sessionId));
        })
        .catch((err) => {
          console.warn(
            `[sandbox-upgrade] Failed to detach shared sandbox on session ${sessionId}:`,
            err,
          );
        });
    }),
    ...plan.refreshTimeoutSessionIds.map(async (sessionId) => {
      await updateSession(sessionId, {
        hibernateAfter: new Date(nowMs + DEFAULT_SANDBOX_TIMEOUT_MS),
        sandboxExpiresAt: null,
      }).catch((err) => {
        console.warn(
          `[sandbox-upgrade] Failed to refresh sandbox timeout on session ${sessionId}:`,
          err,
        );
      });
    }),
  ]);
}
