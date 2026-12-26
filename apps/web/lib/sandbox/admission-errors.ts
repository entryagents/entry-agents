/* eslint-disable max-classes-per-file -- Related typed admission outcomes share one boundary. */
export const SANDBOX_CAPACITY_WAITING = "SANDBOX_CAPACITY_WAITING";
export const SANDBOX_ADMISSION_RECOVERY_REQUIRED =
  "SANDBOX_ADMISSION_RECOVERY_REQUIRED";

export class SandboxCapacityQueuedError extends Error {
  readonly code = SANDBOX_CAPACITY_WAITING;
  constructor(
    readonly queueId: string,
    readonly position: number,
  ) {
    super(
      `${SANDBOX_CAPACITY_WAITING}: Waiting for an available cloud workspace. Existing workspaces are retained.`,
    );
    this.name = "SandboxCapacityQueuedError";
  }
}
export function isSandboxCapacityQueuedMessage(message: string): boolean {
  return message.startsWith(`${SANDBOX_CAPACITY_WAITING}:`);
}
export class SandboxAdmissionRecoveryRequiredError extends Error {
  readonly code = SANDBOX_ADMISSION_RECOVERY_REQUIRED;
  constructor() {
    super(
      `${SANDBOX_ADMISSION_RECOVERY_REQUIRED}: Previous workspace allocation could not be confirmed. The reservation is retained; contact support for verified recovery.`,
    );
    this.name = "SandboxAdmissionRecoveryRequiredError";
  }
}

export class SandboxAdmissionCancelledError extends Error {
  readonly code = "SANDBOX_ADMISSION_CANCELLED";
  constructor() {
    super(
      "SANDBOX_ADMISSION_CANCELLED: Workspace request was cancelled or expired. Retry explicitly if you still need it.",
    );
    this.name = "SandboxAdmissionCancelledError";
  }
}
