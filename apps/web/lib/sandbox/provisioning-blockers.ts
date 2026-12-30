/** Only verified, deterministic setup messages qualify. In particular,
 * generic HTTP, timeout, quota and transient provider failures remain retryable. */
export type ProvisioningBlocker =
  | "missing-github-token"
  | "invalid-boxd-identity"
  | "retained-legacy-workspace";

export const RETAINED_LEGACY_WORKSPACE_NOTICE =
  "Retained legacy workspace requires verified recovery. Contact support to recover an existing verified workspace backup; no replacement VM was created and the original workspace reference was retained.";

export const PROVISIONING_STATE_UNKNOWN_NOTICE =
  "Workspace setup status could not be verified. No replacement workspace was started. Retry shortly.";
export const PROVISIONING_RECOVERY_REQUIRED_NOTICE =
  "Earlier workspace setup ended. Its reference is retained because recovery could not be verified. No replacement workspace was started. Contact support for recovery.";
export const PROVISIONING_STILL_RUNNING_NOTICE =
  "Workspace did not finish starting. Existing setup is retained; retry once it is ready.";

/** This admission was not authorized by the current provisioning owner.
 * Do not translate it into a failure that clears the retained claim. */
export class ProvisioningClaimRetainedError extends Error {
  constructor() {
    super(PROVISIONING_STATE_UNKNOWN_NOTICE);
    this.name = "ProvisioningClaimRetainedError";
  }
}

export class WorkspaceDemandRecoveryError extends Error {
  constructor(message = RETAINED_LEGACY_WORKSPACE_NOTICE) {
    super(message);
    this.name = "WorkspaceDemandRecoveryError";
  }
}

/** The retired provider may hold a runtime handle or a persistent Modal disk. */
export function hasRetainedLegacyWorkspace(state: unknown): boolean {
  if (!state || typeof state !== "object") return false;
  const record = state as Record<string, unknown>;
  return (
    (record.type === "modal" || record.type === "novita") &&
    ((typeof record.sandboxId === "string" && record.sandboxId.length > 0) ||
      (record.type === "modal" &&
        typeof record.volumeName === "string" &&
        record.volumeName.length > 0))
  );
}

export function classifyProvisioningBlocker(
  message: string | null | undefined,
): ProvisioningBlocker | null {
  if (message === "Connect GitHub to access repositories")
    return "missing-github-token";
  if (
    message ===
    "boxd workspace is missing a stable machine name; reprovision the session"
  )
    return "invalid-boxd-identity";
  if (message === RETAINED_LEGACY_WORKSPACE_NOTICE)
    return "retained-legacy-workspace";
  return null;
}

/** A failed setup is rechecked only against the dependency that blocked it.
 * Never create, delete, or guess a Boxd identity here. Explicit repair/restore
 * paths remain available and an updated state or usable OAuth token unblocks
 * the next automatic attempt. */
export async function getUnchangedProvisioningBlocker(
  session: {
    lifecycleState?: string | null;
    lifecycleError?: string | null;
    cloneUrl?: string | null;
    readOnlyGithub?: boolean | null;
    kind?: string | null;
    sandboxState?: unknown;
  },
  hasGitHubToken: () => Promise<boolean>,
): Promise<ProvisioningBlocker | null> {
  if (session.lifecycleState !== "failed") return null;
  const blocker = classifyProvisioningBlocker(session.lifecycleError);
  if (blocker === "missing-github-token") {
    // Review workspaces use scoped installation credentials, not this token.
    if (
      !session.cloneUrl ||
      session.readOnlyGithub ||
      session.kind === "pr_review"
    )
      return null;
    return (await hasGitHubToken()) ? null : blocker;
  }
  if (blocker === "retained-legacy-workspace") {
    return hasRetainedLegacyWorkspace(session.sandboxState) ? blocker : null;
  }
  if (blocker === "invalid-boxd-identity") {
    const state = session.sandboxState;
    if (
      !state ||
      typeof state !== "object" ||
      !("type" in state) ||
      state.type !== "boxd"
    )
      return null;
    const name = "machineName" in state ? state.machineName : undefined;
    return typeof name !== "string" ||
      !name ||
      /^entry-undefined(?:-|$)/.test(name)
      ? blocker
      : null;
  }
  return null;
}
