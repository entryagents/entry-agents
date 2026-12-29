import {
  parseQueuedWorkspaceStart,
  type QueuedWorkspaceStart,
} from "@/components/sandbox/sandbox-admission-client";
import type { SandboxInfo } from "./session-chat-context";

type CreateSandboxResponse =
  | { kind: "ready"; sandbox: SandboxInfo & { type: string } }
  | { kind: "queued"; queued: QueuedWorkspaceStart };

type CreateSandboxErrorResponse = {
  error?: string;
  reason?: string;
  code?: string;
  actionUrl?: string;
};

type WorkspaceCreateStatus =
  | "WORKSPACE_SETUP_IN_PROGRESS"
  | "WORKSPACE_RECOVERY_REQUIRED"
  | "SANDBOX_ADMISSION_RECOVERY_REQUIRED"
  | "SANDBOX_ADMISSION_CANCELLED"
  | "SANDBOX_CONCURRENCY_LIMIT_REACHED";

export type SandboxCreateErrorDetails = {
  message: string;
  code?: string;
  workspaceStatus?: WorkspaceCreateStatus;
  actionUrl?: string;
};

class SandboxCreateRequestError extends Error {
  readonly reason?: string;
  readonly code?: string;
  readonly actionUrl?: string;
  readonly workspaceStatus?: WorkspaceCreateStatus;
  readonly status: number;
  readonly responseBody?: string;

  constructor(
    message: string,
    options: {
      status: number;
      workspaceStatus?: WorkspaceCreateStatus;
      reason?: string;
      code?: string;
      actionUrl?: string;
      responseBody?: string;
    },
  ) {
    super(message);
    this.name = "SandboxCreateRequestError";
    this.reason = options.reason;
    this.code = options.code;
    this.actionUrl = options.actionUrl;
    this.workspaceStatus = options.workspaceStatus;
    this.status = options.status;
    this.responseBody = options.responseBody;
  }
}

function parseCreateSandboxErrorResponse(
  rawBody: string,
): CreateSandboxErrorResponse | null {
  if (!rawBody) {
    return null;
  }

  try {
    const parsed = JSON.parse(rawBody) as unknown;
    if (!parsed || typeof parsed !== "object") {
      return null;
    }

    return parsed as CreateSandboxErrorResponse;
  } catch {
    return null;
  }
}

function getOptionalString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }

  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function getSandboxCreateErrorDetails(
  error: unknown,
): SandboxCreateErrorDetails {
  if (error instanceof SandboxCreateRequestError) {
    return {
      message: error.message,
      actionUrl: error.actionUrl,
      ...(error.code ? { code: error.code } : {}),
      ...(error.workspaceStatus
        ? { workspaceStatus: error.workspaceStatus }
        : {}),
    };
  }

  if (error instanceof Error && error.message.trim().length > 0) {
    return { message: error.message };
  }

  return { message: "Failed to create sandbox. Please try again." };
}

function getFallbackSandboxCreateErrorMessage(status: number): string {
  if (status === 403) {
    return "Sandbox access denied. Please reconnect GitHub and try again.";
  }

  return "Failed to create sandbox. Please try again.";
}

export async function createSandbox(
  cloneUrl: string | undefined,
  branch: string | undefined,
  isNewBranch: boolean,
  sessionId: string,
  sandboxType?: string,
  queueId?: string,
): Promise<CreateSandboxResponse> {
  const response = await fetch("/api/sandbox", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      repoUrl: cloneUrl,
      branch: cloneUrl ? (branch ?? "main") : undefined,
      isNewBranch: cloneUrl ? isNewBranch : false,
      sessionId,
      ...(sandboxType ? { sandboxType } : {}),
      ...(queueId ? { queueId } : {}),
    }),
  });

  const rawBody = await response.text().catch(() => "");
  const payload = parseCreateSandboxErrorResponse(rawBody);
  const queued = parseQueuedWorkspaceStart(response.status, payload);
  if (queued) return { kind: "queued", queued };

  if (!response.ok) {
    const message =
      getOptionalString(payload?.error) ??
      getFallbackSandboxCreateErrorMessage(response.status);

    throw new SandboxCreateRequestError(message, {
      status: response.status,
      reason: getOptionalString(payload?.reason),
      // The server uses 402 for account entitlements, not provider/network failures.
      code:
        response.status === 402 ? getOptionalString(payload?.code) : undefined,
      // These status-only 409/429 responses are not entitlement failures.
      ...(response.status === 409 &&
      (payload?.code === "WORKSPACE_SETUP_IN_PROGRESS" ||
        payload?.code === "WORKSPACE_RECOVERY_REQUIRED" ||
        payload?.code === "SANDBOX_ADMISSION_RECOVERY_REQUIRED" ||
        payload?.code === "SANDBOX_ADMISSION_CANCELLED")
        ? { workspaceStatus: payload.code }
        : response.status === 429 &&
            payload?.code === "SANDBOX_CONCURRENCY_LIMIT_REACHED"
          ? { workspaceStatus: payload.code }
          : {}),
      actionUrl: getOptionalString(payload?.actionUrl),
      responseBody: rawBody || undefined,
    });
  }

  const data = payload as unknown as Record<string, unknown> | null;
  const state = data?.sandboxState;
  const identity =
    state && typeof state === "object"
      ? (state as Record<string, unknown>)
      : null;
  const providerType = identity?.type;
  const runtimeReady =
    (providerType === "boxd" &&
      Boolean(getOptionalString(identity?.machineId))) ||
    (providerType === "local" && Boolean(getOptionalString(identity?.rootDir)));

  if (
    response.status !== 200 ||
    !data ||
    Boolean(getOptionalString(data.error)) ||
    !getOptionalString(data.mode) ||
    typeof data.createdAt !== "number" ||
    !Number.isFinite(data.createdAt) ||
    data.createdAt <= 0 ||
    !(
      data.timeout === null ||
      (typeof data.timeout === "number" &&
        Number.isFinite(data.timeout) &&
        data.timeout > 0)
    ) ||
    !runtimeReady ||
    (providerType !== "boxd" && providerType !== "local")
  )
    throw new Error("Workspace returned no ready state");

  return {
    kind: "ready",
    sandbox: {
      type: providerType,
      createdAt: data.createdAt,
      timeout: data.timeout,
      ...(typeof data.lifecycleVersion === "number" &&
      Number.isSafeInteger(data.lifecycleVersion) &&
      data.lifecycleVersion >= 0
        ? { lifecycleVersion: data.lifecycleVersion }
        : {}),
      ...(typeof data.currentBranch === "string"
        ? { currentBranch: data.currentBranch }
        : {}),
    },
  };
}
