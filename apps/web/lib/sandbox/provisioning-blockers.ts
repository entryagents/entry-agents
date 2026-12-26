/** Only the two verified, deterministic setup messages qualify. In particular,
 * generic HTTP, timeout, quota and transient provider failures remain retryable. */
export type ProvisioningBlocker =
  | "missing-github-token"
  | "invalid-boxd-identity";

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
