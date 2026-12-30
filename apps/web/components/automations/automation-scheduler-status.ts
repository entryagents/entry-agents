type Schedule = {
  id: string;
  status: "active" | "paused" | "auto_paused";
  schedulerRunId: string | null;
};
type PendingClaims = ReadonlyMap<string, string | null>;

export function scheduleNeedsRecovery(
  schedule: Schedule,
  pending: PendingClaims,
): boolean {
  return (
    schedule.status === "active" &&
    (!schedule.schedulerRunId ||
      schedule.schedulerRunId.startsWith("pending-scheduler:") ||
      pending.has(schedule.id))
  );
}

/** No-op saves must not erase a prior unconfirmed launch result. */
export function rememberSchedulerOutcome(
  pending: PendingClaims,
  schedule: Schedule,
  schedulerPending?: boolean,
): PendingClaims {
  if (schedulerPending === undefined) return pending;
  const next = new Map(pending);
  if (schedulerPending) next.set(schedule.id, schedule.schedulerRunId ?? null);
  else next.delete(schedule.id);
  return next;
}

/** List refresh can prove a different concrete claim, not health of the same retained ID. */
export function reconcileSchedulerOutcomes(
  pending: PendingClaims,
  schedules: readonly Schedule[],
): PendingClaims {
  if (!pending.size) return pending;
  const next = new Map(pending);
  for (const id of pending.keys()) {
    const schedule = schedules.find((item) => item.id === id);
    const observed = schedule?.schedulerRunId;
    if (
      !schedule ||
      (schedule.status === "active" &&
        observed &&
        !observed.startsWith("pending-scheduler:") &&
        observed !== pending.get(id))
    )
      next.delete(id);
  }
  return next;
}
