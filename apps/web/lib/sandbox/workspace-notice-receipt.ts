/** Status-only evidence for dismissing a previous *local* recovery notice.
 * This proves the old lifecycle generation no longer reports a blocker,
 * not that any file backup or physical machine has been restored. */
export type WorkspaceNoticeReceipt = {
  sessionId: string;
  lifecycleVersion: number;
  blocked: boolean;
  requestedAt: number;
};

export function readWorkspaceNoticeReceipt(
  data: unknown,
  sessionId: string,
  requestedAt: number,
): WorkspaceNoticeReceipt | null {
  if (!data || typeof data !== "object" || !("noticeReceipt" in data))
    return null;
  const receipt = data.noticeReceipt;
  if (
    !receipt ||
    typeof receipt !== "object" ||
    !("sessionId" in receipt) ||
    receipt.sessionId !== sessionId ||
    !("lifecycleVersion" in receipt) ||
    typeof receipt.lifecycleVersion !== "number" ||
    !Number.isSafeInteger(receipt.lifecycleVersion) ||
    receipt.lifecycleVersion < 0 ||
    !("blocked" in receipt) ||
    typeof receipt.blocked !== "boolean" ||
    !Number.isSafeInteger(requestedAt)
  )
    return null;
  return {
    sessionId,
    lifecycleVersion: receipt.lifecycleVersion,
    blocked: receipt.blocked,
    requestedAt,
  };
}

export function acceptWorkspaceNoticeReceipt(
  current: WorkspaceNoticeReceipt | null,
  next: WorkspaceNoticeReceipt,
) {
  return current?.sessionId === next.sessionId &&
    (current.lifecycleVersion > next.lifecycleVersion ||
      current.requestedAt >= next.requestedAt)
    ? current
    : next;
}

export function shouldClearWorkspaceRecoveryNotice(
  failure: {
    sessionId: string;
    lifecycleVersion: number;
    failedAt: number;
    workspaceStatus?: string;
    code?: string;
    actionUrl?: string;
  },
  receipt: WorkspaceNoticeReceipt | null,
  sessionId: string,
): boolean {
  if (
    failure.actionUrl ||
    (failure.code &&
      !["WORKSPACE_SETUP_IN_PROGRESS", "WORKSPACE_RECOVERY_REQUIRED"].includes(
        failure.code,
      ))
  )
    return false;
  return Boolean(
    receipt &&
    failure.sessionId === sessionId &&
    receipt.sessionId === sessionId &&
    ["WORKSPACE_SETUP_IN_PROGRESS", "WORKSPACE_RECOVERY_REQUIRED"].includes(
      failure.workspaceStatus ?? "",
    ) &&
    receipt.requestedAt > failure.failedAt &&
    receipt.lifecycleVersion > failure.lifecycleVersion &&
    !receipt.blocked,
  );
}
