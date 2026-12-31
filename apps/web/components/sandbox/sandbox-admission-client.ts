export type WorkspaceAdmission = {
  queueId: string;
  status: "waiting" | "reserved" | "uncertain";
  position: number;
  expiresAt?: string | null;
};

export type QueuedWorkspaceStart = {
  admission: WorkspaceAdmission;
  workerStartFailed: boolean;
};

export function parseWorkspaceAdmission(
  value: unknown,
): WorkspaceAdmission | null {
  if (value === null) return null;
  if (!value || typeof value !== "object")
    throw new Error("Invalid workspace queue status");
  const row = value as Record<string, unknown>;
  if (
    typeof row.queueId !== "string" ||
    !row.queueId ||
    typeof row.status !== "string" ||
    !["waiting", "reserved", "uncertain"].includes(row.status) ||
    typeof row.position !== "number" ||
    !Number.isSafeInteger(row.position) ||
    row.position < 0
  )
    throw new Error("Invalid workspace queue status");
  return {
    queueId: row.queueId,
    status: row.status as WorkspaceAdmission["status"],
    position: row.position,
    expiresAt: typeof row.expiresAt === "string" ? row.expiresAt : null,
  };
}

export function parseQueuedWorkspaceStart(
  status: number,
  value: unknown,
): QueuedWorkspaceStart | null {
  if (status !== 202 && status !== 503) return null;
  const body = value as Record<string, unknown> | null;
  if (body?.code !== "SANDBOX_CAPACITY_WAITING" || body.status !== "waiting") {
    if (status === 202)
      throw new Error(
        "Workspace request is pending but returned no queue ID. Refresh status before retrying.",
      );
    return null;
  }
  const admission = parseWorkspaceAdmission(body);
  if (!admission) throw new Error("Missing workspace queue identity");
  return { admission, workerStartFailed: status === 503 };
}

export function workspaceAdmissionStatusUrl(sessionId: string): string {
  return `/api/sandbox/admission?sessionId=${encodeURIComponent(sessionId)}`;
}

export async function fetchWorkspaceAdmission(
  url: string,
): Promise<WorkspaceAdmission | null> {
  const response = await fetch(url, { cache: "no-store" });
  if (!response.ok) throw new Error("Could not refresh workspace queue status");
  const body = await response.json();
  return parseWorkspaceAdmission(body?.admission);
}

export async function cancelWorkspaceAdmission(
  sessionId: string,
  queueId: string,
): Promise<boolean> {
  const response = await fetch("/api/sandbox/admission", {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sessionId, queueId }),
  });
  if (response.status === 409) return false;
  if (!response.ok) throw new Error("Could not cancel workspace request");
  const body = await response.json();
  return body?.cancelled === true;
}
