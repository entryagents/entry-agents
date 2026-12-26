/** Pure queue accounting. Physical identities and in-flight reservations are
 * kept separate; uncertain allocations are never expired by a clock. */
export type AdmissionQueueRow = {
  id: string;
  sessionId: string;
  sequence: number;
  status: "waiting" | "reserved" | "uncertain";
  requestedVcpus: number;
  expiresAt: Date;
};

export type AdmissionPhysicalSession = {
  id: string;
  handle: string | null;
  vcpus: number;
  hasLegacyWriter: boolean;
};

export const SANDBOX_QUEUE_MAX_WAIT_MS = 30 * 60_000;

export function isExpiredAdmission(row: AdmissionQueueRow, now: Date): boolean {
  return row.status === "waiting" && row.expiresAt.getTime() <= now.getTime();
}

export function assessSandboxAdmission(input: {
  now: Date;
  requestId: string;
  rows: readonly AdmissionQueueRow[];
  physicalSessions: readonly AdmissionPhysicalSession[];
  maxVms: number;
  maxVcpus: number;
}) {
  const rows = input.rows.filter((row) => !isExpiredAdmission(row, input.now));
  const request = rows.find((row) => row.id === input.requestId);
  if (!request) return { status: "expired" as const };
  const handles = new Map<string, number>();
  let reserved = 0;
  let reservedVcpus = 0;
  const admittedSessions = new Set(rows.map((row) => row.sessionId));
  for (const session of input.physicalSessions) {
    const vcpus = Math.max(1, session.vcpus);
    if (session.handle) {
      handles.set(
        session.handle,
        Math.max(handles.get(session.handle) ?? 0, vcpus),
      );
    } else if (session.hasLegacyWriter && !admittedSessions.has(session.id)) {
      // During rollout, account for legacy in-flight workers which predate
      // queue rows. New waiting workers always have a waiting row.
      reserved++;
      reservedVcpus += vcpus;
    }
  }
  for (const row of rows) {
    if (row.status !== "waiting") {
      // May temporarily double count after handle publication; safe until
      // the reservation is released with a fenced commit.
      reserved++;
      reservedVcpus += row.requestedVcpus;
    }
  }
  const activeVms = handles.size + reserved;
  const activeVcpus = [...handles.values()].reduce(
    (sum, n) => sum + n,
    reservedVcpus,
  );
  const waiting = rows
    .filter((row) => row.status === "waiting")
    .sort((a, b) => a.sequence - b.sequence);
  const position = waiting.findIndex((row) => row.id === request.id) + 1;
  if (request.status === "uncertain")
    return { status: "uncertain" as const, activeVms, activeVcpus };
  if (request.status === "reserved")
    return { status: "reserved" as const, position: 0, activeVms, activeVcpus };
  if (request.requestedVcpus > input.maxVcpus || input.maxVms < 1)
    return { status: "impossible" as const, activeVms, activeVcpus };
  if (
    position === 1 &&
    activeVms + 1 <= input.maxVms &&
    activeVcpus + request.requestedVcpus <= input.maxVcpus
  ) {
    return { status: "admit" as const, activeVms, activeVcpus };
  }
  return { status: "waiting" as const, position, activeVms, activeVcpus };
}
