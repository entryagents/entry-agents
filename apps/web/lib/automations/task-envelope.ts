/** The task message contains data, not system instructions. JSON escaping
 * preserves arbitrary repository/user strings without creating new roles. */
export function buildAutomationTaskEnvelope(input: {
  name: string;
  prompt: string;
  executionMode: "sandbox_free" | "sandbox";
  triggerType: "scheduled" | "manual";
  timezone: string;
  repoOwner?: string | null;
  repoName?: string | null;
  repoBranch?: string | null;
  maxSpendCentsPerRun?: number | null;
}): string {
  return JSON.stringify(
    {
      taskType: "automation",
      name: input.name,
      executionMode: input.executionMode,
      trigger: input.triggerType,
      timezone: input.timezone,
      repository:
        input.repoOwner && input.repoName
          ? {
              owner: input.repoOwner,
              name: input.repoName,
              branch: input.repoBranch ?? null,
            }
          : null,
      maxModelSpendCents: input.maxSpendCentsPerRun ?? null,
      savedTaskInstructions: input.prompt,
    },
    null,
    2,
  );
}

export function buildReviewTaskEnvelope(input: {
  customTask: boolean;
  isIssueOnly?: boolean;
  repoOwner: string;
  repoName: string;
  prNumber: number;
  prTitle?: string | null;
  headSha: string;
  headBranch?: string | null;
  baseBranch?: string | null;
  sandboxChecks: boolean;
  customRules?: string | null;
  ignorePatterns?: string[] | null;
  requestedFocus?: string | null;
}): string {
  return JSON.stringify(
    {
      taskType: input.customTask ? "github_mention" : "pr_review",
      itemType: input.isIssueOnly ? "issue" : "pull_request",
      repository: { owner: input.repoOwner, name: input.repoName },
      itemNumber: input.prNumber,
      itemTitle: input.prTitle ?? null,
      verifiedHeadSha: input.isIssueOnly ? null : input.headSha,
      headBranch: input.headBranch ?? null,
      baseBranch: input.baseBranch ?? null,
      sandboxChecks: input.sandboxChecks,
      repositoryReviewFocus: input.customRules ?? null,
      ignorePatterns: input.ignorePatterns ?? [],
      requestedFocus:
        input.requestedFocus ||
        (input.customTask
          ? "Inspect this item and provide helpful analysis."
          : null),
    },
    null,
    2,
  );
}
